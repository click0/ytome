/** Об'єкт починається з "{" і лапки або "}": "{not json}" у поясненні можна не перевіряти */
const OBJECT_START = /\{(?=\s*["}])/g;
/**
 * Кожна спроба може прочитати відповідь до кінця — без межі час був би квадратичним.
 * Справжній об'єкт знаходиться з першої-другої.
 */
const MAX_ATTEMPTS = 20;

/**
 * JSON з відповіді моделі: перший {...}, навіть якщо довкола є пояснення чи ```json.
 * Обгортку не вирізаємо: ``` усередині рядка — частина відповіді.
 */
export function parseJsonReply(text: string): any {
  let attempts = 0;
  // Перший збалансований об'єкт {...} з урахуванням рядків: текст після нього
  // (навіть із "}") не ламає розбір
  for (const { index: start } of text.matchAll(OBJECT_START)) {
    if (++attempts > MAX_ATTEMPTS) break;
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          break;   // не JSON — пробуємо з наступної "{"
        }
      }
    }
  }
  throw new Error('AI reply contains no JSON object');
}
