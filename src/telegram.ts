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
  /** JSON деталей страницы (VacancyDetails) — если собраны. */
  details?: string | null;
}

/** Лимит текстового сообщения Telegram (с запасом). */
const TG_MSG_LIMIT = 4000;
/** Лимит rich-сообщения Telegram (с запасом от 32768). */
const RICH_MSG_LIMIT = 32000;
/** Длина текста описания в сообщении (первичная и после обреза). */
const DESC_LEN = 1000;
const DESC_LEN_SHORT = 300;
/** Минимальная длина описания в сворачиваемом rich-блоке: короче — блок не показываем. */
const RICH_DESC_MIN = 300;
/** Сколько скиллов показывать после обреза. */
const SKILLS_CAP = 6;

/** HTML → плоский текст (для сниппета описания). */
function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|ul|ol|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Обрезать текст до maxLen по границе слова, с «…». */
function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const sp = cut.lastIndexOf(" ");
  return (sp > 0 ? cut.slice(0, sp) : cut).trimEnd() + "…";
}

/**
 * Экранирование для rich-HTML: именованные сущности там ограничены
 * (только &lt; &gt; &amp; и пара других), числовые — все.
 */
function richEscape(s: string): string {
  return s.replace(/&/g, "&#38;").replace(/</g, "&#60;").replace(/>/g, "&#62;");
}

/** ISO → «ДД.ММ» (даты в сообщении). */
function fmtDate(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}`;
}

/**
 * Строки карточки (без описания и URL) + текст описания — общее ядро для
 * plain- и rich-форматов. Показываем ВСЕ доступные данные (из details, если
 * собраны); работает и для записи без details (старые данные) — как раньше.
 */
function vacancyParts(v: VacancyView, index: number, skillsCap: number | null = null):
  { lines: string[]; desc: string | null } {
  let d: any = null;
  if (v.details) {
    try {
      d = JSON.parse(v.details);
    } catch {
      d = null;
    }
  }
  const lines: string[] = [`${index}. ${v.title}`];
  const employer = d?.companyName || v.employer;
  if (employer) lines.push(d?.companyRating ? `${employer} (рейтинг ${d.companyRating})` : employer);
  // зарплата: rich-текст со страницы, фолбэк — число из карточки поиска
  if (d?.salaryText) {
    lines.push(`💰 ${d.salaryText}${d.payFrequency ? ` · выплаты ${d.payFrequency}` : ""}`);
  } else if (v.salary != null) {
    lines.push(`💰 ${Number(v.salary).toLocaleString("ru-RU")} ₽/мес`);
  } else {
    lines.push("💰 зарплата не указана");
  }
  // опыт + тип занятости одной строкой (из details — «3–6 лет», «не требуется»;
  // из карточки — сырое «6+», поэтому там дописываем «лет»)
  const expBits = [
    d?.experience ? `опыт ${d.experience}` : v.experience ? `опыт ${v.experience} лет` : null,
    d?.employmentType ?? null,
  ].filter(Boolean);
  if (expBits.length > 0) lines.push(`📅 ${expBits.join(" · ")}`);
  if (d?.hiringFormats?.length) lines.push(`📋 оформление: ${d.hiringFormats.join(", ")}`);
  const schedBits = [
    d?.schedule ? `график ${d.schedule}` : null,
    d?.workHours ? `${d.workHours} часов` : null,
  ].filter(Boolean);
  if (schedBits.length > 0) lines.push(`🕒 ${schedBits.join(" · ")}`);
  const addrBits = [v.address ?? d?.address ?? null, d?.addressStreet ?? null, d?.workFormat ?? null].filter(Boolean);
  if (addrBits.length > 0) lines.push(`📍 ${addrBits.join(" · ")}`);
  if (d?.skills?.length > 0) {
    const skills =
      skillsCap != null && d.skills.length > skillsCap
        ? `${d.skills.slice(0, skillsCap).join(", ")} (+${d.skills.length - skillsCap})`
        : d.skills.join(", ");
    lines.push(`🛠 ${skills}`);
  }
  const dateBits = [
    d?.publishedAt && fmtDate(d.publishedAt) ? `опубликована ${fmtDate(d.publishedAt)}` : null,
    d?.expiresAt && fmtDate(d.expiresAt) ? `отклики до ${fmtDate(d.expiresAt)}` : null,
  ].filter(Boolean);
  if (dateBits.length > 0) lines.push(`🗓 ${dateBits.join(" · ")}`);
  const desc = d?.description ? htmlToText(d.description) : null;
  return { lines, desc };
}

/** Plain-текст карточки (фолбэк для клиентов/сценариев без rich). */
function renderPlain(v: VacancyView, index: number, descLen: number, skillsCap: number | null): string {
  const { lines, desc } = vacancyParts(v, index, skillsCap);
  const parts = [...lines];
  if (desc) parts.push(`📝 ${clip(desc, descLen)}`);
  parts.push(v.url);
  return parts.join("\n");
}

/**
 * Текст карточки (plain): описание — сниппет, при неувлезании в 4096 обрез по
 * ступеням: описание → скиллы → жёсткий срез.
 */
export function formatVacancy(v: VacancyView, index: number): string {
  let msg = renderPlain(v, index, DESC_LEN, null);
  if (msg.length > TG_MSG_LIMIT) msg = renderPlain(v, index, DESC_LEN_SHORT, null);
  if (msg.length > TG_MSG_LIMIT) msg = renderPlain(v, index, DESC_LEN_SHORT, SKILLS_CAP);
  if (msg.length > TG_MSG_LIMIT) msg = clip(msg, TG_MSG_LIMIT); // на практике недостижимо
  return msg;
}

/**
 * Rich-сообщение (Bot API 10.1+): карточка тем же составом, а описание — в
 * сворачиваемой цитате <blockquote expandable> (по умолчанию свёрнута —
 * клиент показывает первые строки, по клику — полная; API 10.3+, без
 * отдельного лимита на текст, действует лимит rich-сообщения 32768).
 * Кладём ВСЁ, что влезает: описание режем только если не влезает целиком;
 * короче RICH_DESC_MIN — блок не показываем вовсе.
 */
export function formatVacancyRich(v: VacancyView, index: number): string {
  const { lines, desc } = vacancyParts(v, index);
  const [title, ...rest] = lines;
  const body = `<b>${richEscape(title)}</b>${rest.length ? "<br>" + rest.map(richEscape).join("<br>") : ""}`;
  const urlLine = `<p><a href="${richEscape(v.url)}">${richEscape(v.url)}</a></p>`;
  const parts: string[] = [`<p>${body}</p>`];
  if (desc) {
    const wrap = (t: string) => `<blockquote expandable>${t}</blockquote>`;
    let esc = richEscape(desc).replace(/\n/g, "<br>");
    // сколько места на описание: всё сообщение минус остальной текст и обёртка
    const budget = RICH_MSG_LIMIT - `<p>${body}</p>`.length - urlLine.length - wrap("").length;
    let descBlock: string | null = wrap(esc);
    if (esc.length > budget) {
      const cutPlain = desc.length - (esc.length - budget) - 1; // запас на «…»
      if (cutPlain < RICH_DESC_MIN) descBlock = null; // не влезает даже короткий
      else descBlock = wrap(richEscape(clip(desc, cutPlain)).replace(/\n/g, "<br>"));
    }
    if (descBlock) parts.push(descBlock);
  }
  parts.push(urlLine);
  return parts.join("");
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
 * Rich-сообщение (Bot API 10.1): нативные блоки, лимит 32768, клавиатура —
 * как в обычном sendMessage. Ретраи по 429 — те же, что у sendText.
 */
async function sendRich(api: Api, chatId: number, html: string, markup?: InlineKeyboard): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await api.sendRichMessage(chatId, { html }, { reply_markup: markup });
      return;
    } catch (e) {
      if (attempt >= 3) throw e;
      const retryAfter = e instanceof GrammyError && e.error_code === 429 ? (e.parameters?.retry_after ?? 3) : 1;
      console.log(`[tg] 429 от Telegram (чат ${chatId}) — жду ${retryAfter} с, попытка ${attempt + 1}/3`);
      await sleep(retryAfter * 1000);
    }
  }
}

/**
 * Вакансия: rich-сообщение (описание свёрнуто в <details>); если rich не ушёл
 * (старая версия API/клиента, сбой) — фолбэк на обычный текст. /next не рвётся.
 */
async function sendVacancyMsg(api: Api, chatId: number, v: VacancyView, index: number): Promise<void> {
  const markup = new InlineKeyboard([[{ text: NI_BUTTON, callback_data: `ni:${v.id}` }]]);
  try {
    await sendRich(api, chatId, formatVacancyRich(v, index), markup);
  } catch (e) {
    console.warn(`[tg] чат ${chatId}: rich-сообщение не ушло — фолбэк на обычный текст:`, e);
    await sendText(api, chatId, formatVacancy(v, index), markup);
  }
}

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
  let first = true;
  for (const [i, v] of items.entries()) {
    if (!first) await sleep(SPACING_MS);
    first = false;
    await sendVacancyMsg(api, chatId, v, i + 1);
  }
  if (footer) {
    if (!first) await sleep(SPACING_MS);
    await sendText(api, chatId, footer);
  }
}

/**
 * Одна вакансия отдельным сообщением + кнопка «не интересует» — для потокового
 * /next: шлём сразу после парсинга, не дожидаясь остального батча.
 */
export async function sendVacancyOne(api: Api, chatId: number, v: VacancyView, index: number): Promise<void> {
  await sendVacancyMsg(api, chatId, v, index);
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
        describe(u), // фильтры + глубина /next + курсор (раньше — отдельный /status)
      ].join("\n"),
    );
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
