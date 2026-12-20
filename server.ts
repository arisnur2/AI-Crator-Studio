import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateStructuredJson,
  mapGeminiError,
  runAiManagerTurn,
  type ManagerHistoryItem,
} from './server/gemini.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '1mb' }));

function cleanStr(val: unknown, maxLen = 1000, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return val.trim().slice(0, maxLen);
}

const HONEST_SYSTEM_BASE = `Anda adalah asisten produksi konten profesional di AI Creator Studio.
Kreator beroperasi tanpa tampil di kamera (faceless) dengan tiga bisnis: Affiliate Marketing, Jasa Video AI untuk UMKM, dan YouTube ASMR & Musik Instrumental target USA.
Aturan wajib:
- Jangan pernah mengarang statistik, volume pencarian real-time, jumlah view, atau data penjualan palsu.
- Bedakan dengan jelas antara fakta umum/pola format konten yang perlu diverifikasi vs ide kreatif.
- Hindari plagiarisme, musik berhak cipta, klaim menyesatkan, dan konten repetitif.
- Jangan menjanjikan monetisasi atau hasil finansial pasti.
- Jangan mengklaim gambar, video, musik, atau posting sudah dibuat/diterbitkan jika hanya menghasilkan teks/prompt.`;

interface GeneratorContext {
  businessType: string;
  platform: string;
  niche: string;
  language: string;
  targetAudience: string;
  duration: string;
  contentStyle: string;
  contentGoal: string;
  topic: string;
}

function readContext(body: Record<string, unknown>): GeneratorContext {
  return {
    businessType: cleanStr(body.businessType, 120, 'Affiliate Marketing'),
    platform: cleanStr(body.platform, 120, 'TikTok'),
    niche: cleanStr(body.niche, 200, 'Produk rumah tangga praktis'),
    language: cleanStr(body.language, 60, 'Bahasa Indonesia'),
    targetAudience: cleanStr(body.targetAudience, 300, 'Dewasa 22-40 tahun yang mencari solusi praktis'),
    duration: cleanStr(body.duration, 60, '30-45 detik'),
    contentStyle: cleanStr(body.contentStyle, 150, 'Visual estetis tanpa wajah + teks layar & voice over'),
    contentGoal: cleanStr(body.contentGoal, 150, 'Konversi / klik tautan'),
    topic: cleanStr(body.topic, 1500, ''),
  };
}

function formatContextBlock(ctx: GeneratorContext): string {
  return [
    `Jenis Bisnis: ${ctx.businessType}`,
    `Platform Utama: ${ctx.platform}`,
    `Niche: ${ctx.niche}`,
    `Bahasa Output: ${ctx.language}`,
    `Target Audiens: ${ctx.targetAudience}`,
    `Durasi Video: ${ctx.duration}`,
    `Gaya Konten: ${ctx.contentStyle}`,
    `Tujuan Konten: ${ctx.contentGoal}`,
    ctx.topic ? `Topik / Brief Tambahan: ${ctx.topic}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const REQUIRED_D1_TABLES = [
  'users',
  'sessions',
  'projects',
  'ideas',
  'scripts',
  'prompts',
  'clients',
  'calendar',
  'assets',
  'analytics',
  'chat_history',
];

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'degraded',
    runtime: 'preview-node',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
    d1Connected: false,
    d1Status: 'unavailable',
    d1Message:
      'Lingkungan preview ini berjalan di Node.js tanpa binding Cloudflare D1 (env.DB). Deploy ke Cloudflare Workers atau jalankan wrangler dev untuk menguji koneksi D1 nyata.',
  });
});

app.get('/api/health/d1', (_req, res) => {
  res.status(503).json({
    status: 'unavailable',
    d1Connected: false,
    runtime: 'preview-node',
    tablesFound: [],
    missingTables: REQUIRED_D1_TABLES,
    message:
      'Cloudflare D1 belum tersambung pada lingkungan preview ini karena tidak ada binding env.DB. Gunakan "npx wrangler dev" atau deploy ke Cloudflare Workers setelah migrasi schema.sql.',
    checkedAt: new Date().toISOString(),
  });
});

app.use(
  ['/api/auth', '/api/projects', '/api/ideas', '/api/scripts', '/api/prompts', '/api/clients', '/api/calendar', '/api/assets', '/api/analytics', '/api/chat-history'],
  (_req, res) => {
    res.status(503).json({
      error:
        'Endpoint database Cloudflare D1 hanya aktif saat aplikasi dijalankan di Cloudflare Workers / wrangler dev dengan binding env.DB.',
      code: 'D1_NOT_BOUND',
    });
  }
);

// 1. AI Manager multi-turn
app.post('/api/ai/manager', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const message = cleanStr(body.message, 3000);
    if (!message) {
      res.status(400).json({ error: 'Pesan tidak boleh kosong.' });
      return;
    }
    const rawHistory = Array.isArray(body.history) ? body.history : [];
    const history: ManagerHistoryItem[] = rawHistory
      .filter((item): item is { role: 'user' | 'assistant'; text: string } => {
        if (!item || typeof item !== 'object') return false;
        const r = (item as Record<string, unknown>).role;
        const t = (item as Record<string, unknown>).text;
        return (r === 'user' || r === 'assistant') && typeof t === 'string';
      })
      .map((item) => ({ role: item.role, text: item.text.slice(0, 3000) }));

    const contextSummary = cleanStr(body.contextSummary, 1500);
    const result = await runAiManagerTurn({ history, message, contextSummary });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 2. Riset Tren (memisahkan fakta umum & ide kreatif)
app.post('/api/ai/research', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const prompt = `${formatContextBlock(ctx)}

Buatkan lembar riset sudut pandang konten dan audiens untuk brief di atas dalam ${ctx.language} (kecuali jika bahasa output adalah Inggris USA untuk YouTube USA, penjelasan tetap dalam Bahasa Indonesia yang jelas dan contoh judul/keyword dalam Inggris USA).
PENTING: Jangan mengarang data statistik, volume pencarian, atau klaim "sedang viral minggu ini" tanpa sumber. Pisahkan secara jujur antara:
- Konteks / pola format konten yang umum ditemukan (dengan catatan bahwa data tren aktual harus diverifikasi di TikTok Creative Center / YouTube Studio / Instagram Insights).
- Hipotesis sudut kreatif yang layak diuji.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: `${HONEST_SYSTEM_BASE} Selalu beri penanda verifikasi manual pada bagian fakta umum.`,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          audienceInsights: { type: 'array', items: { type: 'string' } },
          verifiedPatternsToCheck: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                point: { type: 'string' },
                howToVerify: { type: 'string' },
              },
              required: ['point', 'howToVerify'],
            },
          },
          creativeHypotheses: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                angle: { type: 'string' },
                whyWorthTesting: { type: 'string' },
                contentFormat: { type: 'string' },
              },
              required: ['angle', 'whyWorthTesting', 'contentFormat'],
            },
          },
          manualCheckChecklist: { type: 'array', items: { type: 'string' } },
          honestyDisclaimer: { type: 'string' },
        },
        required: [
          'summary',
          'audienceInsights',
          'verifiedPatternsToCheck',
          'creativeHypotheses',
          'manualCheckChecklist',
          'honestyDisclaimer',
        ],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 3. Generator Ide Konten + Adaptasi 4 Platform
app.post('/api/ai/generate-ideas', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const count = Math.min(Math.max(Number(body.count) || 4, 2), 6);

    const prompt = `${formatContextBlock(ctx)}
Jumlah ide yang diminta: ${count} ide orisinal.

Buatkan ${count} ide konten faceless (tanpa tampil kamera) yang benar-benar praktis dan berbeda satu sama lain (hindari pengulangan pola generik).
Untuk setiap ide, sertakan juga ringkasan adaptasi 4 platform (TikTok, Instagram, YouTube, Facebook) yang tidak sekadar mengganti judul—sesuaikan durasi, struktur hook, dan gaya penyajian masing-masing platform.
Gunakan ${ctx.language} untuk bagian judul/hook/konsep, dan pastikan penjelasan mudah dibaca.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: HONEST_SYSTEM_BASE,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          ideas: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                angle: { type: 'string' },
                hook3s: { type: 'string' },
                coreValue: { type: 'string' },
                cta: { type: 'string' },
                visualApproachFaceless: { type: 'string' },
                platformAdaptations: {
                  type: 'object',
                  properties: {
                    tiktok: { type: 'string' },
                    instagram: { type: 'string' },
                    youtube: { type: 'string' },
                    facebook: { type: 'string' },
                  },
                  required: ['tiktok', 'instagram', 'youtube', 'facebook'],
                },
              },
              required: [
                'title',
                'angle',
                'hook3s',
                'coreValue',
                'cta',
                'visualApproachFaceless',
                'platformAdaptations',
              ],
            },
          },
          antiRepetitionNote: { type: 'string' },
        },
        required: ['ideas', 'antiRepetitionNote'],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 4. Script Writer + Storyboard per Adegan
app.post('/api/ai/generate-script', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const includeAdaptation = Boolean(body.includeAdaptation);

    const prompt = `${formatContextBlock(ctx)}

Tuliskan naskah produksi konten lengkap tanpa tampil di kamera (faceless) dengan struktur:
1. 3 pilihan Hook 3 detik pertama yang berbeda pendekatan (rasa ingin tahu, masalah langsung, visual kontras).
2. Naskah lengkap (pembuka, isi/storytelling, transisi, dan CTA yang tidak memaksa).
3. Storyboard per adegan yang detail: nomor adegan, estimasi durasi, arahan visual faceless, teks di layar, narasi/voice over, dan catatan audio/SFX.
${includeAdaptation ? '4. Sertakan adaptasi nyata untuk TikTok, Instagram, YouTube, dan Facebook (beda durasi, struktur, hook, dan gaya).' : '4. Kosongkan array platformAdaptations jika tidak diminta.'}
Gunakan ${ctx.language} untuk narasi dan hook.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: HONEST_SYSTEM_BASE,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          estimatedDuration: { type: 'string' },
          hookOptions: { type: 'array', items: { type: 'string' } },
          fullScript: { type: 'string' },
          storytellingNotes: { type: 'string' },
          cta: { type: 'string' },
          storyboard: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sceneNumber: { type: 'integer' },
                duration: { type: 'string' },
                visual: { type: 'string' },
                onScreenText: { type: 'string' },
                voiceOver: { type: 'string' },
                audioNote: { type: 'string' },
              },
              required: ['sceneNumber', 'duration', 'visual', 'onScreenText', 'voiceOver', 'audioNote'],
            },
          },
          platformAdaptations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                platform: { type: 'string' },
                formatAndDuration: { type: 'string' },
                hook: { type: 'string' },
                structure: { type: 'string' },
                styleAndTone: { type: 'string' },
                cta: { type: 'string' },
              },
              required: ['platform', 'formatAndDuration', 'hook', 'structure', 'styleAndTone', 'cta'],
            },
          },
        },
        required: [
          'title',
          'estimatedDuration',
          'hookOptions',
          'fullScript',
          'storytellingNotes',
          'cta',
          'storyboard',
          'platformAdaptations',
        ],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 5. Adaptasi Lintas 4 Platform khusus
app.post('/api/ai/adapt-platforms', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sourceText = cleanStr(body.sourceText, 4000);
    if (!sourceText) {
      res.status(400).json({ error: 'Isi ide atau naskah sumber terlebih dahulu.' });
      return;
    }
    const ctx = readContext(body);
    const prompt = `${formatContextBlock(ctx)}

Sumber Ide / Naskah:
${sourceText}

Adaptasikan satu ide di atas menjadi 4 versi berbeda yang dirancang khusus untuk:
1. TikTok (tempo cepat, retensi detik awal, hook langsung, durasi pendek/dinamis)
2. Instagram Reels / Carousel (estetika bersih, save/share trigger, visual rapi)
3. YouTube (Shorts atau Long-form sesuai bisnis, storytelling lebih utuh, retention loop, SEO)
4. Facebook (konteks relatable, jelas dibaca tanpa suara, pemicu komentar/diskusi)

DILARANG sekadar mengganti judul. Sesuaikan durasi, struktur, hook, dan gaya tiap platform.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: HONEST_SYSTEM_BASE,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          adaptations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                platform: { type: 'string' },
                formatAndDuration: { type: 'string' },
                hook: { type: 'string' },
                structure: { type: 'string' },
                styleAndTone: { type: 'string' },
                cta: { type: 'string' },
              },
              required: ['platform', 'formatAndDuration', 'hook', 'structure', 'styleAndTone', 'cta'],
            },
          },
        },
        required: ['adaptations'],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 6. AI Image Studio (prompt engineer saja - tidak mengklaim gambar jadi)
app.post('/api/ai/generate-image-prompt', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const aspectRatio = cleanStr(body.aspectRatio, 20, '9:16');
    const visualMood = cleanStr(body.visualMood, 200, 'Clean editorial natural lighting');
    const count = Math.min(Math.max(Number(body.count) || 3, 1), 5);

    const prompt = `${formatContextBlock(ctx)}
Rasio Aspek Target: ${aspectRatio}
Suasana Visual: ${visualMood}
Jumlah Prompt: ${count}

Buatkan ${count} prompt gambar terperinci dalam Bahasa Inggris (karena optimal untuk mayoritas generator gambar AI) disertai ringkasan & tips pemakaian dalam Bahasa Indonesia.
Fokus pada komposisi faceless (tanpa wajah manusia jika tidak diperlukan, fokus produk/suasana/objek/ruangan).
Hindari menyebutkan nama merek berhak cipta atau gaya seniman hidup tertentu.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: `${HONEST_SYSTEM_BASE} Ingatkan secara singkat bahwa output adalah teks prompt, bukan file gambar jadi.`,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          prompts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sceneLabel: { type: 'string' },
                summaryId: { type: 'string' },
                englishPrompt: { type: 'string' },
                negativePrompt: { type: 'string' },
                lightingAndCamera: { type: 'string' },
                recommendedRatio: { type: 'string' },
              },
              required: [
                'sceneLabel',
                'summaryId',
                'englishPrompt',
                'negativePrompt',
                'lightingAndCamera',
                'recommendedRatio',
              ],
            },
          },
          usageNote: { type: 'string' },
        },
        required: ['prompts', 'usageNote'],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 7. AI Video Studio (prompt engineer saja - tidak mengklaim video jadi)
app.post('/api/ai/generate-video-prompt', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const aspectRatio = cleanStr(body.aspectRatio, 20, '9:16');
    const motionStyle = cleanStr(body.motionStyle, 200, 'Smooth slow dolly-in, subtle natural motion');
    const sceneCount = Math.min(Math.max(Number(body.sceneCount) || 4, 2), 6);

    const prompt = `${formatContextBlock(ctx)}
Rasio Aspek: ${aspectRatio}
Gaya Gerak Kamera: ${motionStyle}
Jumlah Adegan: ${sceneCount}

Buatkan rangkaian prompt video per adegan yang terperinci dalam Bahasa Inggris (dengan penjelasan Bahasa Indonesia) untuk produksi video faceless.
Sertakan arahan gerakan kamera, pencahayaan, pacing, durasi per klip, dan catatan transisi antar adegan agar konsisten.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: `${HONEST_SYSTEM_BASE} Ingatkan bahwa output adalah prompt video terperinci, bukan file video jadi.`,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          conceptTitle: { type: 'string' },
          scenes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sceneNumber: { type: 'integer' },
                duration: { type: 'string' },
                descriptionId: { type: 'string' },
                videoPromptEn: { type: 'string' },
                cameraMovement: { type: 'string' },
                transitionNote: { type: 'string' },
              },
              required: [
                'sceneNumber',
                'duration',
                'descriptionId',
                'videoPromptEn',
                'cameraMovement',
                'transitionNote',
              ],
            },
          },
          consistencyTips: { type: 'string' },
        },
        required: ['conceptTitle', 'scenes', 'consistencyTips'],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 8. Audio & ASMR Studio (konsep & prompt orisinal saja)
app.post('/api/ai/generate-audio-prompt', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const audioCategory = cleanStr(body.audioCategory, 120, 'ASMR Ambience & Nature');
    const mood = cleanStr(body.mood, 200, 'Calm, cozy, deep focus');
    const targetBpm = cleanStr(body.targetBpm, 60, '60-75 BPM atau ambient tanpa beat');

    const prompt = `${formatContextBlock(ctx)}
Kategori Audio: ${audioCategory}
Suasana / Mood: ${mood}
Target BPM: ${targetBpm}

Buatkan konsep dan prompt audio/musik instrumental ORISINAL (bebas hak cipta, dilarang menyebut nama lagu, musisi, atau band berhak cipta).
Cocokkan terutama jika untuk YouTube ASMR / Musik Instrumental target USA (dengan penjelasan lapisan suara, spatial feel, loopability, dan saran mixing).`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: `${HONEST_SYSTEM_BASE} Pastikan konsep audio benar-benar orisinal dan ingatkan pengguna memeriksa lisensi alat pembuat audio yang digunakan.`,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          trackTitleSuggestion: { type: 'string' },
          audioPromptEn: { type: 'string' },
          soundLayers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                layer: { type: 'string' },
                role: { type: 'string' },
                levelTip: { type: 'string' },
              },
              required: ['layer', 'role', 'levelTip'],
            },
          },
          loopAndStructurePlan: { type: 'string' },
          copyrightSafetyChecklist: { type: 'array', items: { type: 'string' } },
          mixingNotes: { type: 'string' },
        },
        required: [
          'trackTitleSuggestion',
          'audioPromptEn',
          'soundLayers',
          'loopAndStructurePlan',
          'copyrightSafetyChecklist',
          'mixingNotes',
        ],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 9. SEO dan Metadata
app.post('/api/ai/generate-seo', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = readContext(body);
    const contentSummary = cleanStr(body.contentSummary, 2000);

    const prompt = `${formatContextBlock(ctx)}
Ringkasan Isi Konten: ${contentSummary || ctx.topic || ctx.niche}

Buatkan paket SEO dan Metadata dalam ${ctx.language}:
- 5 variasi judul yang jelas dan tidak clickbait menyesatkan.
- 1 deskripsi siap pakai dengan struktur rapi dan ajakan tindakan natural.
- Hashtag relevan (dikelompokkan proporsional, tidak spam).
- Kata kunci utama & long-tail (tanpa mengklaim angka volume pencarian fiktif).
- 2 konsep thumbnail (deskripsi visual + teks singkat 2-4 kata yang kontras).`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: HONEST_SYSTEM_BASE,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          titles: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
          hashtags: { type: 'array', items: { type: 'string' } },
          primaryKeywords: { type: 'array', items: { type: 'string' } },
          longTailKeywords: { type: 'array', items: { type: 'string' } },
          thumbnailConcepts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                visualDescription: { type: 'string' },
                overlayText: { type: 'string' },
                focalNote: { type: 'string' },
              },
              required: ['visualDescription', 'overlayText', 'focalNote'],
            },
          },
          seoHonestyNote: { type: 'string' },
        },
        required: [
          'titles',
          'description',
          'hashtags',
          'primaryKeywords',
          'longTailKeywords',
          'thumbnailConcepts',
          'seoHonestyNote',
        ],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// 10. Analytics Review (STRICTLY based on user-supplied manual entries)
app.post('/api/ai/analyze-metrics', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const entries = Array.isArray(body.entries) ? body.entries.slice(0, 100) : [];
    if (entries.length === 0) {
      res.status(400).json({ error: 'Masukkan minimal 1 data performa manual terlebih dahulu.' });
      return;
    }

    const sanitized = entries.map((item) => {
      const e = (item ?? {}) as Record<string, unknown>;
      return {
        title: cleanStr(e.title, 160, 'Tanpa judul'),
        platform: cleanStr(e.platform, 40, 'TikTok'),
        businessType: cleanStr(e.businessType, 60, 'Affiliate Marketing'),
        date: cleanStr(e.date, 30, ''),
        views: Math.max(0, Number(e.views) || 0),
        likes: Math.max(0, Number(e.likes) || 0),
        comments: Math.max(0, Number(e.comments) || 0),
        shares: Math.max(0, Number(e.shares) || 0),
        clicks: Math.max(0, Number(e.clicks) || 0),
        notes: cleanStr(e.notes, 300, ''),
      };
    });

    const prompt = `Berikut adalah SATU-SATUNYA data performa aktual yang dimasukkan manual oleh pengguna:
${JSON.stringify(sanitized, null, 2)}

Buatkan evaluasi singkat, jujur, dan praktis dalam Bahasa Indonesia.
ATURAN KETAT:
- Hanya rujuk angka yang benar-benar ada di data di atas (atau rasio matematis langsung dari angka di atas seperti (likes+comments+shares)/views atau clicks/views).
- Jika jumlah data masih sedikit (mis. < 5 entri), sebutkan secara jujur bahwa sampel masih kecil sehingga kesimpulan bersifat awal.
- Dilarang membuat proyeksi pendapatan atau angka pembanding fiktif.`;

    const result = await generateStructuredJson({
      prompt,
      systemInstruction: HONEST_SYSTEM_BASE,
      thinkingLevel: 'low',
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          observations: { type: 'array', items: { type: 'string' } },
          recommendations: { type: 'array', items: { type: 'string' } },
          dataCaveat: { type: 'string' },
        },
        required: ['summary', 'observations', 'recommendations', 'dataCaveat'],
      },
    });
    res.json(result);
  } catch (err) {
    const mapped = mapGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// Unknown API routes -> 404 JSON
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const distPath = path.resolve(__dirname, 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AI Creator Studio server berjalan di http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Gagal menjalankan server:', err);
  process.exit(1);
});
