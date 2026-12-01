// Node fetch (undici) в отличие от curl НЕ читает http(s)_proxy из окружения,
// а api.telegram.org с этой машины без прокси недоступен.
// Подключаем EnvHttpProxyAgent: читает http_proxy/https_proxy/no_proxy из env
// и становится глобальным диспетчером для fetch.
// ВАЖНО: это чинит только ГЛОБАЛЬНЫЙ fetch. grammy ходит через node-fetch —
// ему прокси-fetch отдельно передаётся в telegram.ts (опция client.fetch).
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const proxy = process.env.https_proxy ?? process.env.HTTPS_PROXY;
setGlobalDispatcher(new EnvHttpProxyAgent());
console.log(proxy ? `[proxy] глобальный fetch через ${proxy}` : "[proxy] прокси не задан, прямой доступ");
