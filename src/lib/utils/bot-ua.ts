const BOT_UA_RE =
  /\b(?!cubot\b)[a-z0-9_-]*bot\b|crawl|spider|slurp|mediapartners|apis-google|chatgpt-user|claude-user|perplexity-user|meta-external|bytespider|headlesschrome|playwright|puppeteer|phantomjs|python-requests|python-urllib|httpx|aiohttp|\bcurl\b|\bwget\b|postman|insomnia|linkchecker|yandex|facebookexternalhit|whatsapp/i;

export function isAutomatedBotUserAgent(userAgent: string): boolean {
  if (!userAgent) return true;
  return BOT_UA_RE.test(userAgent);
}
