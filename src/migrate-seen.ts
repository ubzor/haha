/**
 * Разовая миграция (после перехода на SQLite/Prisma):
 *  1. Создаёт строки User для всех из TG_USER_IDS: владелец — активен сразу,
 *     остальные — активируются своим /start.
 *  2. Импорт старых seen-ид из seen.json в Seen владельца (в Vacancy — заглушки,
 *     т.к. в seen.json хранились только id).
 *  3. Удаляет seen.json.
 *
 * Запуск: npm run migrate:seen
 */
import "dotenv/config";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_SEARCH, TG_OWNER_ID, TG_USER_IDS } from "./config.js";
import { prisma } from "./db.js";

const SEEN_FILE = fileURLToPath(new URL("../seen.json", import.meta.url));

async function main(): Promise<void> {
  // 1) Пользователи из белого списка
  for (const id of TG_USER_IDS) {
    const chatId = BigInt(id);
    const isOwner = id === TG_OWNER_ID;
    await prisma.user.upsert({
      where: { chatId },
      update: {},
      create: {
        chatId,
        // Владелец уже подписан до БД — не заставляем его /start заново.
        // Остальные активируются отправкой /start (и привяжутся к своему профилю).
        active: isOwner,
        query: DEFAULT_SEARCH.query,
        area: DEFAULT_SEARCH.area,
        salary: DEFAULT_SEARCH.salary,
        maxPages: DEFAULT_SEARCH.maxPages,
        profile: isOwner ? null : "user2",
      },
    });
  }

  // 2) seen.json -> Seen владельца
  if (existsSync(SEEN_FILE)) {
    const ids = JSON.parse(readFileSync(SEEN_FILE, "utf8")) as string[];
    const owner = await prisma.user.findUniqueOrThrow({ where: { chatId: BigInt(TG_OWNER_ID) } });
    const existing = new Set(
      (await prisma.seen.findMany({ where: { userId: owner.id }, select: { vacancyId: true } })).map(
        (r) => r.vacancyId,
      ),
    );
    const toImport = ids.filter((id) => !existing.has(id));
    if (toImport.length > 0) {
      await prisma.$transaction([
        ...toImport.map((id) =>
          prisma.vacancy.upsert({
            where: { id },
            update: {},
            create: { id, title: "(импортировано из seen.json)", employer: "", url: `https://hh.ru/vacancy/${id}` },
          }),
        ),
        ...toImport.map((id) =>
          prisma.seen.upsert({
            where: { userId_vacancyId: { userId: owner.id, vacancyId: id } },
            update: {},
            create: { userId: owner.id, vacancyId: id },
          }),
        ),
      ]);
    }
    console.log(`[migrate] seen: импортировано ${toImport.length} из ${ids.length} id`);
    unlinkSync(SEEN_FILE);
    console.log("[migrate] seen.json удалён");
  } else {
    console.log("[migrate] seen.json не найден — импорт пропущен");
  }

  const users = await prisma.user.findMany({ orderBy: { id: "asc" } });
  console.log(
    "[migrate] пользователи:",
    users.map((u) => `chat ${u.chatId}${u.firstName ? ` (${u.firstName})` : ""} active=${u.active} profile=${u.profile ?? "user1 (владелец)"}`).join("; "),
  );
}

main()
  .catch((e) => {
    console.error("[migrate] ошибка:", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
