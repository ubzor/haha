/**
 * Одноразовое наполнение: детали (description + details) для вакансий, уже
 * лежащих в БД, но собранных до появления парсинга страниц вакансий.
 * Проходит ВСЕ вакансии с details=null, открывает каждую страницу в табе
 * браузера профиля (анонимный доступ работает — страницы публичные).
 *
 * Запуск: npm run migrate:details [profile]
 * ВАЖНО: не запускать, пока бот использует тот же профиль (по умолчанию
 * user1) — профиль занят его браузером (BrowserOfflineError).
 */
import "dotenv/config";
import { prisma } from "./db.js";
import { closeAllProfiles, fetchVacancyDetails, getProfile } from "./hh.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const profile = process.argv[2] ?? "user1";
  const rows = await prisma.vacancy.findMany({ where: { details: null }, orderBy: { firstSeenAt: "asc" } });
  if (rows.length === 0) {
    console.log("[details] все вакансии уже наполнены");
    return;
  }
  console.log(`[details] вакансий без деталей: ${rows.length}, профиль: ${profile}`);

  const ctx = await getProfile(profile);
  try {
    for (const v of rows) {
      const d = await fetchVacancyDetails(ctx, v.id);
      if (d) {
        await prisma.vacancy.update({
          where: { id: v.id },
          data: { details: JSON.stringify(d) },
        });
        console.log(
          `✓ ${v.id} ${v.title} — ${d.skills.length} скиллов, зарплата: ${d.salaryText ?? "не указана"}, описание: ${d.description?.length ?? 0} симв.`,
        );
      } else {
        console.log(`✗ ${v.id} ${v.title} — детали не собраны (см. лог выше)`);
      }
      // как humanDelay в hh.ts: не спамим hh.ru
      await sleep(1500 + Math.random() * 3000);
    }
  } finally {
    await closeAllProfiles();
  }
}

main()
  .catch((e) => {
    console.error("[details] ошибка:", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
