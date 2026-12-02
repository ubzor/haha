import "./proxy.js"; // должен быть первым: настраивает глобальный fetch до любых запросов
import { dayKey, TG_OWNER_ID, TG_TOKEN } from "./config.js";
import { prisma } from "./db.js";
import { BrowserOfflineError, HhBlockedError, closeAllProfiles, peekTotal, searchVacancies, type Vacancy } from "./hh.js";
import { createBot, footerLine, sendNoPreview, sendVacancyOne } from "./telegram.js";

// Пер-юзерная блокировка: один /next за раз, повторные — «уже ищу»
const busy = new Set<number>();

const bot = createBot(TG_TOKEN, prisma, (chatId, n) => {
  void handleMore(chatId, n);
}, (profile) => peekTotal(profile));

/** Прочитать пользователя (для /next): активная строка или null. */
async function loadUser(chatId: number) {
  return prisma.user.findFirst({ where: { chatId: BigInt(chatId), active: true } });
}

/**
 * Обработчик /next: поиск в профиле пользователя, дедупликация по его Seen,
 * пуш, запись в журнал Run. Ошибки — requester'у и владельцу.
 */
async function handleMore(chatId: number, n: number): Promise<void> {
  if (busy.has(chatId)) {
    await bot.api.sendMessage(chatId, "Уже ищу новые вакансии — подождите немного.").catch(() => {});
    return;
  }
  busy.add(chatId);
  const startedAt = new Date();
  const tStart = Date.now();
  try {
    const u = await loadUser(chatId);
    if (!u) return; // отписался, пока шёл /start или во время ожидания

    const seenRows = await prisma.seen.findMany({ where: { userId: u.id }, select: { vacancyId: true } });
    // NotInterested ⊆ Seen (отметить можно только присланное), но дедупликацию
    // фиксируем явно: отфильтрованное не шлём никогда
    const niRows = await prisma.notInterested.findMany({ where: { userId: u.id }, select: { vacancyId: true } });
    const seen = new Set([...seenRows, ...niRows].map((s) => s.vacancyId));

    // Первый запрос за день — снова с первой страницы (сверху свежие приоритетные),
    // в течение дня идём вглубь от сохранённого курсора
    const today = dayKey();
    const startPage = u.lastSearchDay === today ? u.searchPage : 0;

    // Поток: как только по вакансии собраны детали — сохраняем, отмечаем Seen
    // и шлём СРАЗУ (не ждём остальных): первая приходит через ~20 с. Seen
    // по одному — если бот упадёт посреди батча, присланные не продублируются.
    let sent = 0;
    const { total, vacancies, nextPage, detailsFailed } = await searchVacancies(
      u.maxPages,
      {
        profile: u.profile ?? "user1",
        exclude: seen,
        freshLimit: n,
        startPage,
        onVacancy: async (v) => {
          sent++;
          await upsertVacancy(v);
          await prisma.seen.create({ data: { userId: u.id, vacancyId: v.id } });
          await sendVacancyOne(bot.api, chatId, v, sent);
        },
      },
    );
    const pushed = vacancies.slice(0, n);

    if (pushed.length === 0) {
      await sendNoPreview(bot.api, chatId, "Новых вакансий не нашлось. Попробуйте позже.");
    } else {
      // Сводка — отдельным сообщением в самом конце
      await sendNoPreview(bot.api, chatId, footerLine(sent));
    }

    // Курсор сохраняем только после успешного поиска: при ошибке повтор
    // продолжит с той же страницы.
    await prisma.user.update({ where: { id: u.id }, data: { searchPage: nextPage, lastSearchDay: today } });

    await prisma.run.create({
      data: { userId: u.id, startedAt, durationMs: Date.now() - tStart, total, found: vacancies.length, pushed: pushed.length },
    });
    console.log(
      `[hh] чат ${chatId}: /next ${n} (стр. ${startPage}) — новых ${vacancies.length}, прислано ${pushed.length}, детали ${pushed.length - detailsFailed}/${pushed.length}, курсор ${nextPage}`,
    );
  } catch (e) {
    const msg =
      e instanceof BrowserOfflineError
        ? e.message
        : e instanceof HhBlockedError
          ? `hh.ru блокирует поиск: ${e.message}`
          : `ошибка поиска: ${(e as Error).message}`;
    console.error(`[hh] чат ${chatId}: ${msg}`);
    const u = await loadUser(chatId).catch(() => null);
    if (u) {
      await prisma.run
        .create({ data: { userId: u.id, startedAt, durationMs: Date.now() - tStart, found: 0, pushed: 0, error: msg } })
        .catch(() => {});
    }
    await bot.api.sendMessage(chatId, `⚠️ ${msg}`).catch(() => {});
    if (chatId !== TG_OWNER_ID) {
      await bot.api.sendMessage(TG_OWNER_ID, `⚠️ [чат ${chatId}] ${msg}`).catch(() => {});
    }
  } finally {
    busy.delete(chatId);
  }
}

async function upsertVacancy(v: Vacancy): Promise<void> {
  const data = {
    title: v.title,
    employer: v.employer,
    salary: v.salary ? Number(v.salary) : null,
    experience: v.experience,
    address: v.address,
    url: v.url,
    details: v.details ?? null,
  };
  await prisma.vacancy.upsert({ where: { id: v.id }, update: data, create: { id: v.id, ...data } });
}

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  console.log("\n[bot] остановка...");
  bot.stop().catch(() => {});
  await closeAllProfiles();
  prisma.$disconnect().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

void bot
  .start({ drop_pending_updates: true })
  .then(() => console.log("[tg] бот остановлен"))
  .catch((e) => {
    console.error("[tg] не удалось запустить бота:", e);
    process.exit(1);
  });

const activeCount = await prisma.user.count({ where: { active: true } });
console.log(`[bot] старт. активных подписчиков: ${activeCount}. Вакансии — по команде /next (без авто-циклов).`);
