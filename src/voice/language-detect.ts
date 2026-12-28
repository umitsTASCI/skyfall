export interface PiperVoiceSpec {
  id: string;
  culture: string;
  name: string;
  gender: "Female" | "Male" | "Neutral";
  modelPath: string;
}

export const PIPER_VOICES_BASE_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main";

export const PIPER_LANGUAGE_VOICES: Record<string, PiperVoiceSpec> = {
  tr: {
    id: "tr_TR-dfki-medium",
    culture: "tr-TR",
    name: "DFKI (Türkçe · Neural)",
    gender: "Male",
    modelPath: "tr/tr_TR/dfki/medium/tr_TR-dfki-medium.onnx",
  },
  en: {
    id: "en_US-lessac-medium",
    culture: "en-US",
    name: "Lessac (English · Neural)",
    gender: "Female",
    modelPath: "en/en_US/lessac/medium/en_US-lessac-medium.onnx",
  },
  de: {
    id: "de_DE-thorsten-medium",
    culture: "de-DE",
    name: "Thorsten (Deutsch · Neural)",
    gender: "Male",
    modelPath: "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx",
  },
  es: {
    id: "es_ES-davefx-medium",
    culture: "es-ES",
    name: "Davefx (Español · Neural)",
    gender: "Male",
    modelPath: "es/es_ES/davefx/medium/es_ES-davefx-medium.onnx",
  },
  fr: {
    id: "fr_FR-siwis-medium",
    culture: "fr-FR",
    name: "Siwis (Français · Neural)",
    gender: "Female",
    modelPath: "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
  },
  ru: {
    id: "ru_RU-irina-medium",
    culture: "ru-RU",
    name: "Irina (Русский · Neural)",
    gender: "Female",
    modelPath: "ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx",
  },
  ar: {
    id: "ar_JO-kareem-medium",
    culture: "ar-JO",
    name: "Kareem (العربية · Neural)",
    gender: "Male",
    modelPath: "ar/ar_JO/kareem/medium/ar_JO-kareem-medium.onnx",
  },
  zh: {
    id: "zh_CN-huayan-medium",
    culture: "zh-CN",
    name: "Huayan (中文 · Neural)",
    gender: "Female",
    modelPath: "zh/zh_CN/huayan/medium/zh_CN-huayan-medium.onnx",
  },
  pt: {
    id: "pt_BR-faber-medium",
    culture: "pt-BR",
    name: "Faber (Português · Neural)",
    gender: "Male",
    modelPath: "pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx",
  },
  it: {
    id: "it_IT-paola-medium",
    culture: "it-IT",
    name: "Paola (Italiano · Neural)",
    gender: "Female",
    modelPath: "it/it_IT/paola/medium/it_IT-paola-medium.onnx",
  },
  nl: {
    id: "nl_NL-mls-medium",
    culture: "nl-NL",
    name: "MLS (Nederlands · Neural)",
    gender: "Neutral",
    modelPath: "nl/nl_NL/mls/medium/nl_NL-mls-medium.onnx",
  },
  pl: {
    id: "pl_PL-gosia-medium",
    culture: "pl-PL",
    name: "Gosia (Polski · Neural)",
    gender: "Female",
    modelPath: "pl/pl_PL/gosia/medium/pl_PL-gosia-medium.onnx",
  },
  uk: {
    id: "uk_UA-ukrainian_tts-medium",
    culture: "uk-UA",
    name: "Ukrainian TTS (Українська · Neural)",
    gender: "Neutral",
    modelPath: "uk/uk_UA/ukrainian_tts/medium/uk_UA-ukrainian_tts-medium.onnx",
  },
  el: {
    id: "el_GR-rapunzelina-low",
    culture: "el-GR",
    name: "Rapunzelina (Ελληνικά · Neural)",
    gender: "Female",
    modelPath: "el/el_GR/rapunzelina/low/el_GR-rapunzelina-low.onnx",
  },
  hi: {
    id: "hi_IN-rohan-medium",
    culture: "hi-IN",
    name: "Rohan (हिन्दी · Neural)",
    gender: "Male",
    modelPath: "hi/hi_IN/rohan/medium/hi_IN-rohan-medium.onnx",
  },
  vi: {
    id: "vi_VN-vais1000-medium",
    culture: "vi-VN",
    name: "VAIS1000 (Tiếng Việt · Neural)",
    gender: "Female",
    modelPath: "vi/vi_VN/vais1000/medium/vi_VN-vais1000-medium.onnx",
  },
  sv: {
    id: "sv_SE-nst-medium",
    culture: "sv-SE",
    name: "NST (Svenska · Neural)",
    gender: "Male",
    modelPath: "sv/sv_SE/nst/medium/sv_SE-nst-medium.onnx",
  },
  fi: {
    id: "fi_FI-harri-medium",
    culture: "fi-FI",
    name: "Harri (Suomi · Neural)",
    gender: "Male",
    modelPath: "fi/fi_FI/harri/medium/fi_FI-harri-medium.onnx",
  },
  da: {
    id: "da_DK-talesyntese-medium",
    culture: "da-DK",
    name: "Talesyntese (Dansk · Neural)",
    gender: "Male",
    modelPath: "da/da_DK/talesyntese/medium/da_DK-talesyntese-medium.onnx",
  },
  no: {
    id: "no_NO-talesyntese-medium",
    culture: "no-NO",
    name: "Talesyntese (Norsk · Neural)",
    gender: "Male",
    modelPath: "no/no_NO/talesyntese/medium/no_NO-talesyntese-medium.onnx",
  },
  cs: {
    id: "cs_CZ-jirka-medium",
    culture: "cs-CZ",
    name: "Jirka (Čeština · Neural)",
    gender: "Male",
    modelPath: "cs/cs_CZ/jirka/medium/cs_CZ-jirka-medium.onnx",
  },
  hu: {
    id: "hu_HU-anna-medium",
    culture: "hu-HU",
    name: "Anna (Magyar · Neural)",
    gender: "Female",
    modelPath: "hu/hu_HU/anna/medium/hu_HU-anna-medium.onnx",
  },
  ro: {
    id: "ro_RO-mihai-medium",
    culture: "ro-RO",
    name: "Mihai (Română · Neural)",
    gender: "Male",
    modelPath: "ro/ro_RO/mihai/medium/ro_RO-mihai-medium.onnx",
  },
  ca: {
    id: "ca_ES-upc_ona-medium",
    culture: "ca-ES",
    name: "Ona (Català · Neural)",
    gender: "Female",
    modelPath: "ca/ca_ES/upc_ona/medium/ca_ES-upc_ona-medium.onnx",
  },
  fa: {
    id: "fa_IR-amir-medium",
    culture: "fa-IR",
    name: "Amir (فارسی · Neural)",
    gender: "Male",
    modelPath: "fa/fa_IR/amir/medium/fa_IR-amir-medium.onnx",
  },
  sk: {
    id: "sk_SK-lili-medium",
    culture: "sk-SK",
    name: "Lili (Slovenčina · Neural)",
    gender: "Female",
    modelPath: "sk/sk_SK/lili/medium/sk_SK-lili-medium.onnx",
  },
  sl: {
    id: "sl_SI-artur-medium",
    culture: "sl-SI",
    name: "Artur (Slovenščina · Neural)",
    gender: "Male",
    modelPath: "sl/sl_SI/artur/medium/sl_SI-artur-medium.onnx",
  },
  sr: {
    id: "sr_RS-serbski_institut-medium",
    culture: "sr-RS",
    name: "Serbski Institut (Српски · Neural)",
    gender: "Male",
    modelPath: "sr/sr_RS/serbski_institut/medium/sr_RS-serbski_institut-medium.onnx",
  },
  sw: {
    id: "sw_CD-lanfrica-medium",
    culture: "sw-CD",
    name: "Lanfrica (Kiswahili · Neural)",
    gender: "Male",
    modelPath: "sw/sw_CD/lanfrica/medium/sw_CD-lanfrica-medium.onnx",
  },
  kk: {
    id: "kk_KZ-iseke-x_low",
    culture: "kk-KZ",
    name: "Iseke (Қазақша · Neural)",
    gender: "Male",
    modelPath: "kk/kk_KZ/iseke/x_low/kk_KZ-iseke-x_low.onnx",
  },
  ka: {
    id: "ka_GE-natia-medium",
    culture: "ka-GE",
    name: "Natia (ქართული · Neural)",
    gender: "Female",
    modelPath: "ka/ka_GE/natia/medium/ka_GE-natia-medium.onnx",
  },
};

const PIPER_VOICE_ID_RE = /^([a-z]{2})_([A-Z]{2})-([a-z0-9_]+)-(x_low|low|medium|high)$/;

function normalizeLangCode(lang: string | undefined): string {
  const clean = (lang ?? "en").trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return clean && PIPER_LANGUAGE_VOICES[clean] ? clean : "en";
}

function countMatches(text: string, re: RegExp): number {
  const m = text.match(re);
  return m ? m.length : 0;
}

export function detectSpeechLanguage(text: string, fallbackLang = "en"): string {
  const fallback = normalizeLangCode(fallbackLang);
  const sample = (text ?? "").trim();
  if (!sample) return fallback;

  // Script-level detection (fast & unambiguous).
  if (/[\u0600-\u06FF]/.test(sample)) {
    return /[\u067E\u0686\u0698\u06AF\u06A9\u06CC]/.test(sample) ? "fa" : "ar";
  }
  if (/[\u0400-\u04FF]/.test(sample)) {
    if (/[іїєґІЇЄҐ]/.test(sample)) return "uk";
    if (/[әғқңөұүһӘҒҚҢӨҰҮҺ]/.test(sample)) return "kk";
    if (/[ђјљњћџЂЈЉЊЋЏ]/.test(sample)) return "sr";
    return "ru";
  }
  if (/[\u4E00-\u9FFF]/.test(sample)) return "zh";
  if (/[\u0370-\u03FF]/.test(sample)) return "el";
  if (/[\u0900-\u097F]/.test(sample)) return "hi";
  if (/[\u10A0-\u10FF]/.test(sample)) return "ka";

  const lower = sample.toLocaleLowerCase("tr");
  const scores: Record<string, number> = {
    tr:
      countMatches(sample, /[ğüşöçıİĞÜŞÖÇ]/g) * 3 +
      countMatches(
        lower,
        /\b(merhaba|tamam|için|bir|ve|evet|hayır|açtım|yaptım|şimdi|ekran|dosya|lütfen|teşekkür|nasıl|bunu|şunu|hazır|bitti|çalışıyor)\b/g,
      ) * 2,
    de:
      countMatches(sample, /[äöüßÄÖÜ]/g) * 3 +
      countMatches(
        lower,
        /\b(und|der|die|das|nicht|bitte|hallo|fertig|für|ist|ich|sie|ein|eine|danke|jetzt)\b/g,
      ) * 2,
    fr:
      countMatches(sample, /[éèêëàâçùûôœîïÉÈÊËÀÂÇÙÛÔŒ]/g) * 2 +
      countMatches(
        lower,
        /\b(bonjour|merci|pour|avec|dans|les|une|est|pas|nous|vous|tout|très|bien|oui|non)\b/g,
      ) * 2,
    es:
      countMatches(sample, /[ñ¡¿Ñ]/g) * 4 +
      countMatches(sample, /[áéíóúÁÉÍÓÚ]/g) * 1.5 +
      countMatches(
        lower,
        /\b(hola|gracias|para|con|por|los|las|está|una|pero|que|como|listo|bien|muy)\b/g,
      ) * 2,
    pt:
      countMatches(sample, /[ãõÃÕ]/g) * 4 +
      countMatches(sample, /[çâêôáéíóú]/g) * 1.2 +
      countMatches(
        lower,
        /\b(olá|obrigado|obrigada|para|com|não|você|está|isso|tudo|bem|pronto)\b/g,
      ) * 2,
    it:
      countMatches(
        lower,
        /\b(ciao|grazie|per|con|sono|questo|fatto|bene|tutto|pronto|come|anche|molto)\b/g,
      ) * 2.5,
    pl:
      countMatches(sample, /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/g) * 3 +
      countMatches(lower, /\b(cześć|dziękuję|proszę|jest|nie|tak|bardzo|gotowe)\b/g) * 2,
    vi:
      countMatches(sample, /[ăâđêôơưĂÂĐÊÔƠƯ]/g) * 3.5,
    nl:
      countMatches(lower, /\b(hallo|bedankt|voor|met|niet|het|een|van|naar|klaar|goed)\b/g) * 2,
    ro:
      countMatches(sample, /[ăâîșțĂÂÎȘȚ]/g) * 3 +
      countMatches(lower, /\b(salut|mulțumesc|pentru|este|sunt|bine|gata)\b/g) * 2,
    hu:
      countMatches(sample, /[őűŐŰ]/g) * 4 +
      countMatches(lower, /\b(szia|köszönöm|nem|igen|nagyon|kész)\b/g) * 2,
    cs:
      countMatches(sample, /[ěščřžůĚŠČŘŽŮ]/g) * 3 +
      countMatches(lower, /\b(ahoj|děkuji|prosím|jsem|není|hotovo)\b/g) * 2,
    sv:
      countMatches(sample, /[åÅ]/g) * 3 +
      countMatches(lower, /\b(hej|tack|för|med|inte|och|det|är|klar)\b/g) * 2,
    fi:
      countMatches(lower, /\b(hei|kiitos|ole|hyvä|nyt|valmis|onko|tämä)\b/g) * 2.5,
    en:
      countMatches(
        lower,
        /\b(the|and|is|are|for|with|this|that|done|ready|hello|please|thank|thanks|you|your|opened|clicked|file|screen|window|working)\b/g,
      ) * 2,
  };

  let bestLang = fallback;
  let bestScore = 0;
  let tied = false;
  for (const [lang, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  if (bestScore < 1.5 || tied) return fallback;
  return bestLang;
}

export function resolvePiperVoiceForText(
  text: string,
  preferredVoice: string | undefined,
  fallbackLang = "en",
): PiperVoiceSpec {
  const trimmed = (preferredVoice ?? "").trim();
  if (trimmed) {
    for (const spec of Object.values(PIPER_LANGUAGE_VOICES)) {
      if (spec.id === trimmed) return spec;
    }
    const match = PIPER_VOICE_ID_RE.exec(trimmed);
    if (match) {
      const lang = match[1]!;
      const country = match[2]!;
      const name = match[3]!;
      const quality = match[4]!;
      return {
        id: trimmed,
        culture: `${lang}-${country}`,
        name: `${name} (${lang}-${country} · Neural)`,
        gender: "Neutral",
        modelPath: `${lang}/${lang}_${country}/${name}/${quality}/${trimmed}.onnx`,
      };
    }
  }
  const detected = detectSpeechLanguage(text, fallbackLang);
  return PIPER_LANGUAGE_VOICES[detected] ?? PIPER_LANGUAGE_VOICES.en!;
}

export function piperModelUrls(spec: PiperVoiceSpec): { onnxUrl: string; jsonUrl: string } {
  const base = `${PIPER_VOICES_BASE_URL}/${spec.modelPath}`;
  return { onnxUrl: base, jsonUrl: `${base}.json` };
}
