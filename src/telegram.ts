import { Bot, type Context } from "grammy";
import { DEFAULT_SEARCH, NEXT_DEFAULT, TG_OWNER_ID, TG_USER_IDS, type SearchParams } from "./config.js";
import type { Prisma, PrismaClient } from "./generated/prisma/client.js";
import type { Vacancy } from "./hh.js";

const CITIES: Record<string, string> = {
  "москва": "1",
  "спб": "155",
  "санкт-петербург": "155",
  "петербург": "155",
  "екатеринбург": "159",
  "новосибирск": "156",
  "казань": "152",
};

const HELP = [
  "/start — подписаться",
  `/next [N] — прислать N новых вакансий (по умолчанию ${NEXT_DEFAULT})`,
  "/search <текст> — сменить запрос",
  "/city <город|id> — город (москва, спб, екб, Новосиб, казань или id региона hh.ru)",
  "/salary <число> — мин. зарплата в рублях (0 — без фильтра)",
  "/pages <число> — сколько страниц выдачи сканировать (1-10, по умолчанию 2)",
  "/status — текущие параметры",
  "/stop — отписаться",
].join("\n");

function describe(p: Pick<SearchParams, "query" | "area" | "salary" | "maxPages">): string {
  const area = p.area ? ` | город: ${p.area}` : "";
  const salary = p.salary ? ` | от ${p.salary.toLocaleString("ru-RU")} ₽` : "";
  return `Запрос: «${p.query}»${area}${salary} | страниц: ${p.maxPages}`;
}

export function createBot(
  token: string,
  db: PrismaClient,
  onRequestMore?: (chatId: number, count: number) => void,
) {
  const bot = new Bot(token, {
    client: {
      // grammy по умолчанию ходит через node-fetch, который игнорирует системный
      // прокси (https_proxy) — а api.telegram.org отсюда доступен только через него.
      // Заменяем на глобальный fetch (undici): диспетчер с EnvHttpProxyAgent
      // выставляется в proxy.ts. baseFetchConfig чистим — там node-fetch-специфичные
      // опции (agent/compress), которые глобальному fetch не нужны.
      fetch: (url: string, init?: RequestInit) => fetch(url, init),
      baseFetchConfig: {},
    },
  });

  const allowed = new Set(TG_USER_IDS);

  // Бот закрытый: всё, что не из белого списка, отбрасываем. На /start от
  // постороннего подсказываем chat id — чтобы владелец добавил его в TG_USER_IDS.
  bot.use(async (ctx, next) => {
    const from = ctx.from;
    if (!from || !allowed.has(from.id)) {
      if (ctx.message?.text?.startsWith("/start")) {
        const chatId = from?.id ?? ctx.chat?.id ?? "?";
        await ctx.reply(
          `Бот закрытый. Ваш chat id: ${chatId}\nПопросите владельца добавить его в TG_USER_IDS (.env) и перезапустить бота.`,
        );
      } else {
        console.log(`[tg] апдейт не из белого списка (id=${from?.id ?? "?"}) — проигнорирован`);
      }
      return;
    }
    if (from.id !== TG_OWNER_ID) {
      console.log(`[tg] апдейт от пользователя id=${from.id} (не владелец)`);
    }
    await next();
  });

  /** Активная подписка чата или null (с подсказкой пользователю). */
  async function getUser(ctx: Context): Promise<Prisma.UserGetPayload<{}> | null> {
    const chatId = ctx.chat?.id;
    if (!chatId) return null;
    const u = await db.user.findUnique({ where: { chatId: BigInt(chatId) } });
    if (!u || !u.active) {
      void ctx.reply("Сначала отправьте /start — я подпишу вас на новые вакансии");
      return null;
    }
    return u;
  }

  bot.command("start", async (ctx) => {
    if (!ctx.chat) return;
    const chatId = BigInt(ctx.chat.id);
    const existing = await db.user.findUnique({ where: { chatId } });
    const u = existing
      ? await db.user.update({
          where: { chatId },
          data: {
            active: true,
            username: ctx.from?.username,
            firstName: ctx.from?.first_name,
          },
        })
      : await db.user.create({
          data: {
            chatId,
            active: true,
            username: ctx.from?.username,
            firstName: ctx.from?.first_name,
            query: DEFAULT_SEARCH.query,
            area: DEFAULT_SEARCH.area,
            salary: DEFAULT_SEARCH.salary,
            maxPages: DEFAULT_SEARCH.maxPages,
          },
        });
    void ctx.reply(
      `Готово! Я присылаю вакансии только по запросу:\n/next — прислать ${NEXT_DEFAULT} новых\n\n${describe(u)}\n\n${HELP}`,
    );
  });

  bot.command("next", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const arg = (ctx.match ?? "").toString().trim();
    let n = NEXT_DEFAULT;
    if (arg) {
      const parsed = Number(arg);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        return ctx.reply(`Формат: /next [число] — от 1 до 50 (по умолчанию ${NEXT_DEFAULT})`);
      }
      n = parsed;
    }
    void ctx.reply(`🔎 Ищу ${n} новых вакансий по запросу «${u.query}»…`);
    onRequestMore?.(Number(u.chatId), n);
  });

  bot.command("search", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const q = (ctx.match ?? "").toString().trim();
    if (!q) return ctx.reply("Формат: /search <текст запроса>");
    await db.user.update({ where: { id: u.id }, data: { query: q } });
    void ctx.reply(`Запрос: «${q}»`);
  });

  bot.command("city", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const arg = (ctx.match ?? "").toString().trim().toLowerCase();
    if (!arg) return ctx.reply("Формат: /city <город или id региона hh.ru>");
    const area = CITIES[arg] ?? (/^\d+$/.test(arg) ? arg : null);
    if (!area) {
      const known = Object.keys(CITIES).filter((k) => k.length > 3).join(", ");
      return ctx.reply(`Город «${arg}» не найден. Понимаю: ${known}, либо передайте id региона из ссылки hh.ru`);
    }
    await db.user.update({ where: { id: u.id }, data: { area } });
    void ctx.reply(`Город: id=${area}`);
  });

  bot.command("salary", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const raw = (ctx.match ?? "").toString().trim().replace(/\s/g, "");
    if (!raw) return ctx.reply("Формат: /salary <число в рублях> (0 — убрать фильтр)");
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return ctx.reply("Это не похоже на число, попробуйте /salary 150000");
    const salary = Math.round(n);
    await db.user.update({ where: { id: u.id }, data: { salary } });
    void ctx.reply(salary ? `Мин. зарплата: ${salary.toLocaleString("ru-RU")} ₽` : "Фильтр по зарплате снят");
  });

  bot.command("pages", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const arg = (ctx.match ?? "").toString().trim();
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > 10) return ctx.reply("Формат: /pages <число от 1 до 10>");
    await db.user.update({ where: { id: u.id }, data: { maxPages: n } });
    void ctx.reply(`Страниц выдачи: ${n}`);
  });

  bot.command("status", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    void ctx.reply(describe(u));
  });

  bot.command("stop", async (ctx) => {
    if (!ctx.chat) return;
    const chatId = BigInt(ctx.chat.id);
    await db.user.update({ where: { chatId }, data: { active: false } });
    void ctx.reply("Отписался. Новые вакансии присылать перестану. /start — снова начать");
  });

  bot.command("help", (ctx) => void ctx.reply(HELP));

  bot.catch((err) => {
    console.error("[tg] ошибка:", err.error);
  });

  return bot;
}

export function formatVacancy(v: Vacancy, index: number): string {
  const salary = v.salary ? `${Number(v.salary).toLocaleString("ru-RU")} ₽/мес` : "зарплата не указана";
  const parts = [`${index}. ${v.title}`];
  if (v.employer) parts.push(v.employer);
  parts.push(`💰 ${salary}`);
  if (v.experience) parts.push(`📅 опыт ${v.experience} лет`);
  if (v.address) parts.push(`📍 ${v.address}`);
  parts.push(v.url);
  return parts.join("\n");
}
