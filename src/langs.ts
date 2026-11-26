/** Must match `LANGS` in src-tauri/src/lib.rs. */
export const LANGS: { code: string; label: string; en: string }[] = [
  { code: "en", label: "English", en: "English" },
  { code: "uz", label: "O'zbekcha", en: "Uzbek" },
  { code: "ru", label: "Русский", en: "Russian" },
  { code: "tr", label: "Türkçe", en: "Turkish" },
  { code: "kk", label: "Қазақша", en: "Kazakh" },
  { code: "ky", label: "Кыргызча", en: "Kyrgyz" },
  { code: "tg", label: "Тоҷикӣ", en: "Tajik" },
  { code: "tk", label: "Türkmençe", en: "Turkmen" },
  { code: "az", label: "Azərbaycanca", en: "Azerbaijani" },
  { code: "de", label: "Deutsch", en: "German" },
  { code: "fr", label: "Français", en: "French" },
  { code: "es", label: "Español", en: "Spanish" },
  { code: "it", label: "Italiano", en: "Italian" },
  { code: "pt", label: "Português", en: "Portuguese" },
  { code: "ar", label: "العربية", en: "Arabic" },
  { code: "fa", label: "فارسی", en: "Persian" },
  { code: "hi", label: "हिन्दी", en: "Hindi" },
  { code: "zh", label: "中文", en: "Chinese" },
  { code: "ja", label: "日本語", en: "Japanese" },
  { code: "ko", label: "한국어", en: "Korean" },
];

/** The only pair MA's TranslateGemma model was trained on. */
export const TG_LANGS = ["en", "uz"];

export function langLabel(code: string) {
  return LANGS.find((l) => l.code === code)?.label ?? code;
}

export function langEnglish(code: string) {
  return LANGS.find((l) => l.code === code)?.en ?? code;
}
