import { Bot, GrammyError, InlineKeyboard, type Api, type Context } from "grammy";
import {
  DEFAULT_MAX_PAGES,
  HH_FILTERS_LABEL,
  LIST_DEFAULT,
  LIST_MAX,
  NEXT_DEFAULT,
  TG_OWNER_ID,
  TG_USER_IDS,
} from "./config.js";
import type { Prisma, PrismaClient } from "./generated/prisma/client.js";

const HELP = [
  "/start — подписаться",
  `/next [N] — прислать N новых вакансий (по умолчанию ${NEXT_DEFAULT})`,
  `/list [N] — просмотренные, не отфильтрованные (по умолчанию ${LIST_DEFAULT})`,
  "/stats — сколько в поиске, просмотрено, «не интересует» и «на рассмотрении»",
  "/stop — отписаться",
].join("\n");

/** Меню команд бота — выпадающий список слева от поля ввода в Telegram. */
const COMMANDS = [
  { command: "start", description: "Подписаться" },
  { command: "next", description: "Новые вакансии" },
  { command: "list", description: "Просмотренные" },
  { command: "stats", description: "Статистика и параметры" },
  { command: "stop", description: "Отписаться" },
  { command: "help", description: "Помощь" },
];

function describe(u: { maxPages: number; searchPage: number; lastSearchDay: string | null }): string {
  const cursor = u.lastSearchDay ? ` | курсор: стр. ${u.searchPage}` : "";
  return `Фильтры: ${HH_FILTERS_LABEL} | страниц за /next: ${u.maxPages}${cursor}`;
}

/**
 * Вакансия, как она показывается в сообщении. Совместимы и объект из hh.ts
 * (salary: string), и строка из БД (salary: number) — в тексте числом или
 * строкой не важно, форматируется через Number().
 */
export interface VacancyView {
  id: string;
  title: string;
  employer: string;
  salary: string | number | null;
  experience: string | null;
  address: string | null;
  url: string;
}

/** Текст карточки в сообщении. */
export function formatVacancy(v: VacancyView, index: number): string {
  const salary = v.salary != null ? `${Number(v.salary).toLocaleString("ru-RU")} ₽/мес` : "зарплата не указана";
  const parts = [`${index}. ${v.title}`];
  if (v.employer) parts.push(v.employer);
  parts.push(`💰 ${salary}`);
  if (v.experience) parts.push(`📅 опыт ${v.experience} лет`);
  if (v.address) parts.push(`📍 ${v.address}`);
  parts.push(v.url);
  return parts.join("\n");
}

/** Сводка в конце /next: «новые N». Общий total по выдаче смотрим в /stats. */
export function footerLine(n: number): string {
  return `новые ${n}`;
}

/** Кнопка «не интересует» под вакансией. */
const NI_BUTTON = "❌ Не интересует";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Пауза между сообщениями батча: Telegram давит ~1 сообщение/с в личный чат,
 * плюс ретраи по 429 (retry_after).
 */
const SPACING_MS = 200;

/** Текст с выключенным превью ссылок: иначе TG рендерит первый URL как блок с картинкой. */
async function sendText(api: Api, chatId: number, text: string, markup?: InlineKeyboard): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await api.sendMessage(chatId, text, {
        link_preview_options: { is_disabled: true },
        reply_markup: markup,
      });
      return;
    } catch (e) {
      if (attempt >= 3) throw e;
      const retryAfter = e instanceof GrammyError && e.error_code === 429 ? (e.parameters?.retry_after ?? 3) : 1;
      console.log(`[tg] 429 от Telegram (чат ${chatId}) — жду ${retryAfter} с, попытка ${attempt + 1}/3`);
      await sleep(retryAfter * 1000);
    }
  }
}

export { sendText as sendNoPreview };

/**
 * Батч вакансий: по сообщению на вакансию (карточка + кнопка «не интересует»
 * под ней) плюс сводка (footer) отдельным последним сообщением. Последовательно:
 * порядок в чате сохраняется, темп — под лимит Telegram.
 */
export async function sendVacancyBatch(
  api: Api,
  chatId: number,
  items: VacancyView[],
  footer = "",
): Promise<void> {
  const msgs = [
    ...items.map((v, i) => ({ text: formatVacancy(v, i + 1), id: v.id as string | null })),
    ...(footer ? [{ text: footer, id: null as string | null }] : []),
  ];
  let first = true;
  for (const m of msgs) {
    if (!first) await sleep(SPACING_MS);
    first = false;
    const markup = m.id
      ? new InlineKeyboard([[{ text: NI_BUTTON, callback_data: `ni:${m.id}` }]])
      : undefined;
    await sendText(api, chatId, m.text, markup);
  }
}

export function createBot(
  token: string,
  db: PrismaClient,
  onRequestMore?: (chatId: number, count: number) => void,
  onSearchTotal?: (profile: string) => Promise<number | null>,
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

  // Меню команд в поле ввода (setMyCommands). init() идемпотентен — тот же
  // промис инициализации, который потом использует start().
  void bot
    .init()
    .then(() => bot.api.setMyCommands(COMMANDS))
    .catch((e) => console.error("[tg] не удалось задать меню команд:", e));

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

  // Чаты, у которых прямо сейчас стримится /list (защита от двойного запроса)
  const listing = new Set<number>();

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
            maxPages: DEFAULT_MAX_PAGES,
          },
        });
    void ctx.reply(
      `Готово! Я присылаю вакансии только по запросу:\n/next — прислать ${NEXT_DEFAULT} новых\n/list — просмотренные, не отфильтрованные\n\nКаждая вакансия — отдельным сообщением с кнопкой «не интересует»: нажатие отфильтрует её — больше не пришлю, в /list она не будет.\n\n${describe(u)}\n\n${HELP}`,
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
    void ctx.reply(`🔎 Ищу ${n} новых вакансий…`);
    onRequestMore?.(Number(u.chatId), n);
  });

  bot.command("list", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const arg = (ctx.match ?? "").toString().trim();
    let n = LIST_DEFAULT;
    if (arg) {
      const parsed = Number(arg);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > LIST_MAX) {
        return ctx.reply(`Формат: /list [число] — от 1 до ${LIST_MAX} (по умолчанию ${LIST_DEFAULT})`);
      }
      n = parsed;
    }
    if (listing.has(chatId)) {
      return void ctx.reply("Уже показываю — подождите немного");
    }
    listing.add(chatId);
    try {
      const marked = await db.notInterested.findMany({ where: { userId: u.id }, select: { vacancyId: true } });
      const where: Prisma.SeenWhereInput = { userId: u.id };
      if (marked.length > 0) where.vacancyId = { notIn: marked.map((m) => m.vacancyId) };
      const rows = await db.seen.findMany({
        where,
        select: { vacancy: true },
        orderBy: { pushedAt: "asc" }, // старые сверху — очередь на разбор
        take: n,
      });
      if (rows.length === 0) {
        await ctx.reply("Просмотренных, не отфильтрованных вакансий нет ✅");
        return;
      }
      console.log(`[tg] чат ${chatId}: /list — показываю ${rows.length}`);
      await sendVacancyBatch(ctx.api, chatId, rows.map((r) => r.vacancy));
    } finally {
      listing.delete(chatId);
    }
  });

  bot.command("stats", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const [seenCount, niCount] = await Promise.all([
      db.seen.count({ where: { userId: u.id } }),
      db.notInterested.count({ where: { userId: u.id } }),
    ]);
    // «В поиске» — живой total с hh.ru через профиль пользователя.
    // Браузер/hh.ru не ответил — счётчики из БД всё равно показываем.
    let totalLine: string;
    try {
      const total = onSearchTotal ? await onSearchTotal(u.profile ?? "user1") : null;
      totalLine =
        total !== null
          ? `🔎 в поиске: ${total.toLocaleString("ru-RU")}`
          : "🔎 в поиске: — (hh.ru не отдал выдачу)";
    } catch (e) {
      totalLine = `🔎 в поиске: — (${(e as Error).message})`;
    }
    console.log(`[tg] чат ${ctx.chat?.id}: /stats — просмотрено ${seenCount}, не интересует ${niCount}`);
    void ctx.reply(
      [
        "📊 Статистика",
        totalLine,
        `👀 просмотрено: ${seenCount}`,
        `❌ не интересует: ${niCount}`,
        `📋 на рассмотрении: ${Math.max(0, seenCount - niCount)}`,
      ].join("\n"),
    );
  });

  bot.command("pages", async (ctx) => {
    const u = await getUser(ctx);
    if (!u) return;
    const arg = (ctx.match ?? "").toString().trim();
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > 10) return ctx.reply("Формат: /pages <число от 1 до 10>");
    await db.user.update({ where: { id: u.id }, data: { maxPages: n } });
    void ctx.reply(`Страниц за один /next: ${n}`);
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

  /**
   * Кнопка «не интересует» под вакансией (одна на сообщение, у старых
   * сообщений /next — несколько в одной клавиатуре; callback_data у всех
   * «ni:<id>»). Отметка в БД, нажатая кнопка — заблокированная 🚫.
   * Текст сообщения не трогаем; клавиатуру перекладываем из текущей — без
   * состояния в памяти, работает после перезапуска бота.
   */
  bot.on("callback_query", async (ctx) => {
    const m = /^ni:(.+)$/.exec(ctx.callbackQuery.data ?? "");
    const msg = ctx.callbackQuery.message;
    const from = ctx.from;
    if (!m || !msg || !from) return;
    const vacancyId = m[1];

    const u = await db.user.findFirst({ where: { chatId: BigInt(from.id) } });
    if (!u) return;

    const rows = msg.reply_markup?.inline_keyboard ?? [];
    const pressed = rows.find(
      (row) => row.some((b) => "callback_data" in b && b.callback_data === `ni:${vacancyId}`),
    );
    if (!pressed) return; // не наше сообщение

    await db.notInterested.upsert({
      where: { userId_vacancyId: { userId: u.id, vacancyId } },
      update: {},
      create: { userId: u.id, vacancyId },
    });
    await ctx.answerCallbackQuery();
    console.log(`[tg] чат ${from.id}: вакансия ${vacancyId} — «не интересует»`);

    const kb = new InlineKeyboard(
      rows.map((row) =>
        row.map((b) =>
          "callback_data" in b && b.callback_data === `ni:${vacancyId}`
            ? InlineKeyboard.disabled(b.text.replace("❌", "🚫"))
            : b,
        ),
      ),
    );
    await ctx.editMessageReplyMarkup({ reply_markup: kb });
  });

  bot.catch((err) => {
    console.error("[tg] ошибка:", err.error);
  });

  return bot;
}
