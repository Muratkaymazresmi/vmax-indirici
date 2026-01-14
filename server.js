const express = require('express');
const cors = require('cors');
const ytdl = require('@distube/ytdl-core');
const axios = require('axios');
const cheerio = require('cheerio');
const rateLimit = require('express-rate-limit');
const https = require('https');
const qs = require('querystring');

const app = express();
const PORT = process.env.PORT || 5000;

// --- SİSTEM DEĞİŞKENLERİ ---
let stats = { totalDownloads: 0, totalVisits: 0, blockedAttacks: 0, startTime: Date.now() };
let visitorLogs = [];
let bannedIPs = new Set(); 

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// --- SSL AYARLARI ---
const agent = new https.Agent({ rejectUnauthorized: false });

// --- GÜVENLİK ---
app.use((req, res, next) => {
    const clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (bannedIPs.has(clientIP)) return res.status(403).send("ERİŞİM ENGELLENDİ");
    if (req.path.startsWith('/api/') || req.path === '/download') {
        visitorLogs.unshift({ ip: clientIP, path: req.path, time: new Date().toLocaleTimeString('tr-TR'), method: req.method });
        if(visitorLogs.length > 50) visitorLogs.pop();
        if(req.path === '/api/info') stats.totalVisits++;
    }
    next();
});

const limiter = rateLimit({ windowMs: 15*60*1000, max: 300 });
app.use(limiter);

const sanitize = (text) => (text || 'video_indir').replace(/[^a-zA-Z0-9]/g, "_").substring(0, 50);

const cleanUrl = (url) => {
    try {
        if (url.includes('instagram.com')) return url.split('?')[0];
        return url;
    } catch (e) { return url; }
};

// --- INSTAGRAM "DISCORD BOT" MOTORU ---
async function getInstagramData(rawUrl) {
    const url = cleanUrl(rawUrl);
    console.log(`[IG] İstek: ${url}`);

    // YÖNTEM 1: META PROXY (DDInstagram / Instagramez)
    // Bu siteler Discord için videoyu hazır eder. Biz de Discord gibi davranıp linki alacağız.
    const proxies = [
        url.replace('instagram.com', 'ddinstagram.com'),
        url.replace('instagram.com', 'instagramez.com'),
        url.replace('instagram.com', 'ggram.app')
    ];

    for (const proxyUrl of proxies) {
        try {
            console.log(`[IG] Proxy Deneniyor: ${proxyUrl}`);
            const { data: html } = await axios.get(proxyUrl, {
                headers: {
                    // Kendimizi Discord Botu gibi tanıtıyoruz
                    'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
                },
                httpsAgent: agent
            });

            const $ = cheerio.load(html);
            // Videoyu meta etiketlerinden çalıyoruz (En temiz yöntem)
            let videoUrl = $('meta[property="og:video"]').attr('content') || 
                           $('meta[property="og:video:secure_url"]').attr('content') ||
                           $('meta[name="twitter:player:stream"]').attr('content');

            if (videoUrl) {
                console.log(`[IG] Proxy (${proxyUrl}) Başarılı!`);
                return {
                    platform: 'instagram',
                    title: 'Instagram Video',
                    thumbnail: 'https://upload.wikimedia.org/wikipedia/commons/a/a5/Instagram_icon.png',
                    author: 'instagram_user',
                    options: [{ url: videoUrl, quality: 'Orijinal (HD)', type: 'video' }]
                };
            }
        } catch (e) {
            console.log(`[IG] Proxy Hatası: ${e.message}`);
        }
    }

    // YÖNTEM 2: INDOWN (Yedek - Seçiciler Güncellendi)
    try {
        console.log("[IG] Yöntem 2 (Indown) deneniyor...");
        const pageResponse = await axios.get('https://indown.io', { httpsAgent: agent });
        const $page = cheerio.load(pageResponse.data);
        const token = $page('input[name="_token"]').val();
        const cookies = pageResponse.headers['set-cookie'];

        const postData = qs.stringify({ 'referer': 'https://indown.io', 'locale': 'en', '_token': token, 'link': url });
        const videoResponse = await axios.post('https://indown.io/download', postData, {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookies },
            httpsAgent: agent
        });

        const $video = cheerio.load(videoResponse.data);
        // İndirme butonlarını daha detaylı tara
        let videoLink = $video('video source').attr('src') || 
                        $video('a.btn-outline-primary').attr('href') || // İndir butonu class'ı
                        $video('a[download]').attr('href');

        if (videoLink) {
            console.log("[IG] Indown Başarılı!");
            return {
                platform: 'instagram',
                title: 'Instagram Video',
                thumbnail: 'https://upload.wikimedia.org/wikipedia/commons/a/a5/Instagram_icon.png',
                author: 'instagram_user',
                options: [{ url: videoLink, quality: 'Orijinal (Yedek)', type: 'video' }]
            };
        }
    } catch (e) { console.log("[IG] Indown Hatası:", e.message); }

    // YÖNTEM 3: API YEDEKLERİ
    try {
        const servers = ['https://api.cobalt.tools/api/json', 'https://co.wuk.sh/api/json'];
        for(const s of servers) {
            console.log(`[IG] API Deneniyor: ${s}`);
            const res = await axios.post(s, { url: url }, { headers: {'Content-Type':'application/json'}, httpsAgent: agent });
            if(res.data.url) return {
                platform:'instagram', title:'IG Video', thumbnail:'https://upload.wikimedia.org/wikipedia/commons/a/a5/Instagram_icon.png', author:'user',
                options:[{url:res.data.url, quality:'API', type:'video'}]
            };
        }
    } catch(e) {}

    return null;
}

// --- TIKTOK API ---
async function getTikTokData(url) {
    try {
        const res = await axios.post('https://www.tikwm.com/api/', { url: url, hd: 1 });
        const data = res.data.data;
        if (!data) throw new Error();
        return {
            platform: 'tiktok',
            title: data.title || 'tiktok',
            thumbnail: data.cover,
            author: data.author.nickname,
            options: [{ url: data.hdplay || data.play, quality: 'HD (Filigransız)', type: 'video' }, { url: data.music, quality: 'MP3 Ses', type: 'audio' }]
        };
    } catch (e) { return null; }
}

// --- ENDPOINTLER ---
app.get('/api/admin/stats', (req, res) => res.json({ stats: { ...stats, uptime: Math.floor((Date.now() - stats.startTime) / 1000) }, logs: visitorLogs, banned: Array.from(bannedIPs) }));
app.post('/api/admin/ban', (req, res) => { if(req.body.ip) { bannedIPs.add(req.body.ip); res.json({success:true}); } });
app.post('/api/admin/unban', (req, res) => { if(req.body.ip) { bannedIPs.delete(req.body.ip); res.json({success:true}); } });

app.get('/api/info', async (req, res) => {
    const { url } = req.query;
    if(!url) return res.status(400).json({error:'Link yok'});

    try {
        if (url.includes('youtu')) {
            const info = await ytdl.getInfo(url);
            const formats = info.formats.filter(f => f.hasVideo && f.hasAudio).sort((a,b)=>b.height-a.height);
            const unique = []; const seen = new Set();
            formats.forEach(v=>{if(!seen.has(v.qualityLabel)){unique.push({itag:v.itag,quality:v.qualityLabel,type:'video',ext:v.container});seen.add(v.qualityLabel);}});
            const audio = info.formats.find(f=>!f.hasVideo && f.hasAudio);
            res.json({
                platform: 'youtube',
                title: info.videoDetails.title,
                thumbnail: info.videoDetails.thumbnails.pop().url,
                author: info.videoDetails.author.name,
                options: [...unique, ...(audio?[{itag:audio.itag,quality:'MP3 Ses',type:'audio',ext:'mp3'}]:[])]
            });
        }
        else if (url.includes('tiktok')) {
            const data = await getTikTokData(url);
            data ? res.json(data) : res.status(400).json({error:'TikTok verisi alınamadı.'});
        }
        else if (url.includes('instagram')) {
            const data = await getInstagramData(url);
            data ? res.json(data) : res.status(400).json({error:'Instagram videosu alınamadı (Hesap gizli veya sunucular yoğun).'});
        }
        else { res.status(400).json({error:'Desteklenmeyen platform'}); }
    } catch (e) { res.status(500).json({error:'Sunucu hatası: ' + e.message}); }
});

app.get('/download', async (req, res) => {
    try {
        stats.totalDownloads++;
        const { url, itag, platform, fileUrl, type, title } = req.query;
        const safeTitle = sanitize(title);
        const ext = type === 'audio' ? 'mp3' : 'mp4';

        res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.${ext}"`);
        
        if (platform === 'youtube') {
            const info = await ytdl.getInfo(url);
            const format = info.formats.find(f => f.itag == itag);
            ytdl(url, { format: format, highWaterMark: 1 << 25 }).pipe(res);
        } else {
            const response = await axios({
                url: fileUrl, method: 'GET', responseType: 'stream',
                headers: { 'User-Agent': 'Mozilla/5.0' },
                httpsAgent: agent
            });
            response.data.pipe(res);
        }
    } catch (e) { console.error("İndirme Hatası:", e.message); }
});

app.listen(PORT, () => console.log(`🚀 SİSTEM HAZIR: http://localhost:${PORT}`));