import "./proxy.js"; // должен быть первым: настраивает глобальный fetch до любых запросов
import { TG_OWNER_ID, TG_TOKEN } from "./config.js";
import { prisma } from "./db.js";
import { BrowserOfflineError, HhBlockedError, closeAllProfiles, searchVacancies, type Vacancy } from "./hh.js";
import { createBot, formatVacancy } from "./telegram.js";

// Пер-юзерная блокировка: один /next за раз, повторные — «уже ищу»
const busy = new Set<number>();

const bot = createBot(TG_TOKEN, prisma, (chatId, n) => {
  void handleMore(chatId, n);
});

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
    const seen = new Set(seenRows.map((s) => s.vacancyId));

    const { total, vacancies } = await searchVacancies(
      { query: u.query, area: u.area, salary: u.salary, maxPages: u.maxPages },
      { profile: u.profile ?? "user1", exclude: seen, freshLimit: n },
    );
    const pushed = vacancies.slice(0, n);

    if (pushed.length === 0) {
      await bot.api.sendMessage(
        chatId,
        "Новых вакансий в выдаче не нашлось. Попробуйте позже, поменяйте запрос (/search) или увеличьте /pages.",
      );
    } else {
      // Сохраняем/обновляем карточки только то, что реально прислали
      for (const v of pushed) await upsertVacancy(v);
      await prisma.seen.createMany({ data: pushed.map((v) => ({ userId: u.id, vacancyId: v.id })) });
      const body = pushed.map((v, i) => formatVacancy(v, i + 1)).join("\n\n");
      await bot.api.sendMessage(chatId, `🆕 Новые вакансии (${pushed.length}):\n\n${body}`);
    }

    await prisma.run.create({
      data: { userId: u.id, startedAt, durationMs: Date.now() - tStart, total, found: vacancies.length, pushed: pushed.length },
    });
    console.log(`[hh] чат ${chatId}: /next ${n} — новых ${vacancies.length}, прислано ${pushed.length}`);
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
