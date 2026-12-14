// User-facing messages of AI Widgets by key and language (#148). Korean is the default and fallback (policy #140:
// Korean and English only). New messages should be added here instead of being written into the code.

const MESSAGES = {
  ko: {
    'run.interrupted.restart': '앱이 다시 시작되어 이 작업의 결과를 받지 못했습니다.',
    'run.interrupted.unknown': '앱이 다시 시작되었거나 예기치 않게 끝나 이 작업의 결과를 받지 못했습니다.',
  },
  en: {
    'run.interrupted.restart': 'The app restarted, so the result of this task was not received.',
    'run.interrupted.unknown': 'The app restarted or ended unexpectedly, so the result of this task was not received.',
  },
};

/** The language to use for a locale such as "ko-KR" or "en-US": 'en' for English, else 'ko'. */
const languageOf = (locale) => (/^en\b/i.test(String(locale || '')) ? 'en' : 'ko');

/** The message for a key in the locale's language, falling back to Korean, then to the key itself. */
function t(key, locale) {
  return MESSAGES[languageOf(locale)][key] ?? MESSAGES.ko[key] ?? key;
}

module.exports = { t, languageOf, MESSAGES };
