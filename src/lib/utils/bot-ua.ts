const BOT_UA_RE =
  /\b(?!cubot\b)[a-z0-9_-]*bot\b|crawl|spider|slurp|mediapartners|apis-google|googleother|google-inspectiontool|storebot-google|adsbot-google|chatgpt-user|claude-user|perplexity-user|meta-external|bytespider|headlesschrome|chrome-lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|statuscake|playwright|puppeteer|phantomjs|python-requests|python-urllib|httpx|aiohttp|node-fetch|undici|axios|\bgot\/|okhttp|\bjava\/|go-http-client|\bcurl\b|\bwget\b|postman|insomnia|linkchecker|yandex|facebookexternalhit|whatsapp/i;

export function isAutomatedBotUserAgent(userAgent: string): boolean {
  if (!userAgent) return true;
  return BOT_UA_RE.test(userAgent);
}
