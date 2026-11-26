# MA Tarjimon — Offline English ⇄ Uzbek Translator

> **English:** MA Tarjimon is a free, offline English ⇄ Uzbek translator for Windows and macOS. It runs a fine-tuned TranslateGemma-4B model locally with llama.cpp, so no internet is needed and your text never leaves your computer.

## Yuklab olish

Windows (`.exe`) va macOS (`.dmg`) o'rnatuvchilari **Actions → Build installers** sahifasidagi eng so'nggi muvaffaqiyatli build'ning **Artifacts** bo'limida turibdi (batafsil: [2-qadam](#2-qadam-ornatuvchilarni-yasash-github-actions--mac-kerak-emas)). Ishga tushirgandan keyin **Model tanlash** tugmasi orqali `.gguf` model faylini tanlang.

## Ilova haqida

Offline English ⇄ O'zbek tarjimon. MA'ning TranslateGemma-4B asosidagi modeli foydalanuvchi kompyuterining o'zida ishlaydi: internet kerak emas, matn hech qayerga yuborilmaydi.

- **Platformalar:** Windows (x64), macOS (Apple Silicon va Intel)
- **Texnologiya:** Tauri 2 + React. Ichida llama.cpp `llama-server` bor.
- **Model:** foydalanuvchi `.gguf` faylni o'zi tanlaydi. Tanlangan model eslab qolinadi va keyingi ochilishda avtomatik yuklanadi. MA'ning TranslateGemma modelidan tashqari istalgan umumiy GGUF model (Qwen, Llama, Gemma, Mistral…) ham ishlaydi.

## Qanday ishlaydi

1. Foydalanuvchi **Model tanlash** tugmasi orqali `.gguf` faylni tanlaydi.
2. Dastur ichidagi `llama-server` shu model bilan `127.0.0.1` dagi bo'sh portda ishga tushadi. Windows'da Vulkan orqali GPU ishlatiladi (NVIDIA/AMD/Intel), Mac'da Metal. "GPU" belgisini olib tashlasa, faqat CPU ishlatiladi.
3. Prompt rejimi avtomatik aniqlanadi (Sozlamalar'da qo'lda ham tanlash mumkin):
   - **TranslateGemma:** fayl nomida `translategemma` bo'lsa yoki GGUF ichidagi shablon shunga mos kelsa. So'rov model o'qitilgan aynan formatda `/completion` ga yuboriladi (`src-tauri/src/lib.rs` → `build_prompt`). Faqat English ⇄ O'zbek.
   - **Umumiy model:** boshqa har qanday GGUF. `llama-server` `--jinja` bilan ishga tushadi va modelning o'z chat shabloni orqali `/v1/chat/completions` ga tarjima topshirig'i yuboriladi (`build_chat_message`). 20 ta til mavjud. Reasoning modellarda "o'ylash" o'chiriladi va `<think>` bloklari olib tashlanadi.
4. Uzun matn qatorlar va gaplarga bo'linadi (TranslateGemma uchun ~300, umumiy modellar uchun ~1200 belgidan), har bo'lak alohida tarjima qilinadi va qayta yig'iladi (`src/chunk.ts`). TranslateGemma bitta gaplar ustida o'qitilgan, shuning uchun bu sifatni saqlaydi va uzun matnda "aylanib qolish"ning oldini oladi.
5. **Sozlamalar:** model turi, kontekst hajmi (2K–32K token), tarjima temperature.

## Rejimlar

Ilovada ikki alohida rejim bor (yuqoridagi **Tarjimon / Chat** tugmalari). Ikkalasi bir xil yuklangan modeldan foydalanadi, rejim almashtirilganda matn va suhbat saqlanib qoladi.

- **Tarjimon:** ikki oyna, til tanlash, uzun matnni bo'laklab tarjima qilish. TranslateGemma bilan ham, umumiy modellar bilan ham ishlaydi.
- **Chat:** model bilan erkin suhbat. Javob so'z-ma-so'z oqim (streaming) bilan chiqadi va istalgan payt to'xtatish mumkin. Tizim ko'rsatmasi (system prompt), temperature, "o'ylash" (reasoning modellar uchun, fikrlash jarayoni yig'ma blokda ko'rsatiladi), javobni nusxalash, qayta javob olish, yangi suhbat. Oxirgi suhbat eslab qolinadi. Faqat umumiy modellar bilan ishlaydi: TranslateGemma suhbatlasha olmaydi, shuning uchun u yuklanganda Chat o'chirilib, ogohlantirish chiqadi.

## 1-qadam: GGUF model tayyorlash (bir marta)

`tools/make_gguf_kaggle.py` ni Kaggle'da ishga tushiring (CPU yetarli). U v2 adapterni base model bilan birlashtiradi, Q8_0 GGUF (~4 GB) yaratadi va uni `translategemma-4b-uzbek-gguf` HF repo'siga yuklaydi.

## 2-qadam: o'rnatuvchilarni yasash (GitHub Actions — Mac kerak emas)

1. **Actions → Build installers → Run workflow** ni bosing (`main` ga har push'da ham ishlaydi).
2. ~15–20 daqiqadan keyin **Artifacts** bo'limida quyidagilar paydo bo'ladi:
   - `MA-Tarjimon-windows-x64` → `.exe` o'rnatuvchi
   - `MA-Tarjimon-macos-arm64` → `.dmg` (M1/M2/M3/M4)
   - `MA-Tarjimon-macos-x64` → `.dmg` (Intel Mac)

Workflow llama.cpp'ning eng so'nggi tayyor build'ini yuklab, dastur ichiga joylaydi. Muayyan versiyani qotirish uchun Run workflow oynasida `llama_tag` ni kiriting (masalan, `b6100`).

## Mahalliy ishlab chiqish

Kerak bo'ladi: Node 20+, Rust (stable), Windows'da WebView2 (Windows 11'da bor), Mac'da Xcode Command Line Tools.

```bash
npm install
npm run fetch-llama          # llama-server'ni src-tauri/resources/llama/ ga yuklaydi
npx tauri icon app-icon.png  # ikonkalarni yaratadi (bir marta)
npm run tauri dev            # dasturni ochadi
npm run tauri build          # o'rnatuvchi yasaydi
```

## Ma'lum cheklovlar

- **Imzo yo'q.** Windows SmartScreen "Noma'lum noshir" deb ogohlantiradi ("More info → Run anyway"). Mac'da birinchi ochilishda o'ng tugma → **Open** qilish kerak. Buni yo'qotish uchun Windows code-signing sertifikati va Apple Developer ID ($99/yil) bilan imzolash kerak.
- **TranslateGemma faqat en ⇄ uz.** MA modeli faqat shu ikki yo'nalishda o'qitilgan. Boshqa tillar uchun umumiy model kerak; ularning o'zbekcha sifati modelga bog'liq.
- **Qurilma talabi:** Q8_0 model uchun ~6 GB bo'sh RAM kerak. Zaif kompyuterlar uchun keyinchalik Q5_K_M (~3 GB) varianti tayyorlanishi mumkin.
- **Kodning holati:** ilova GitHub Actions orqali build qilingan va TranslateGemma modeli bilan ishlayapti. Prompt formati va matnni bo'lish mantig'i unit-testdan o'tgan. Umumiy model va Chat rejimi yangi qo'shilgan va hali haqiqiy modellar bilan sinalmagan.

## Fayllar

| Fayl | Vazifasi |
|---|---|
| `src/App.tsx` | Asosiy oyna: Tarjimon/Chat rejimlari, model tanlash, GPU belgisi, sozlamalar |
| `src/Translator.tsx` | Tarjimon rejimi: ikki oyna, til tanlash, bo'laklab tarjima |
| `src/Chat.tsx` | Chat rejimi: suhbat, streaming, to'xtatish, chat sozlamalari |
| `src/chunk.ts` | Uzun matnni bo'laklarga ajratish va qayta yig'ish |
| `src/store.ts` | Sozlamalarni `localStorage` da saqlash |
| `src-tauri/src/lib.rs` | `llama-server`ni ishga tushirish/to'xtatish, model turini aniqlash, tarjima va streaming chat so'rovlari |
| `scripts/fetch-llama.mjs` | llama.cpp build'ini yuklab olish |
| `.github/workflows/build.yml` | Windows va macOS o'rnatuvchilarini yasash |
| `tools/make_gguf_kaggle.py` | Adapterni birlashtirish va GGUF yaratish (Kaggle) |
