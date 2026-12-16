const BOT_UA_RE =
  /bot|crawl|spider|slurp|mediapartners|adsbot|apis-google|oai-searchbot|chatgpt-user|claude-searchbot|claude-user|claudebot|perplexitybot|perplexity-user|duckassistbot|applebot|amazonbot|meta-external|bytespider|ahrefsbot|semrushbot|headlesschrome|playwright|puppeteer|phantomjs|python-requests|python-urllib|httpx|aiohttp|curl|wget|postman|insomnia|linkchecker|petalbot|yandex|baiduspider|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|slackbot|discordbot/i;

export function isAutomatedBotUserAgent(userAgent: string): boolean {
  if (!userAgent) return true;
  return BOT_UA_RE.test(userAgent);
}
