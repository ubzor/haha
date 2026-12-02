// Быстрый тест: запуск профиля user1, проверка логина и парсинг живой выдачи
// с фиксированными фильтрами (2 страницы, без дедупликации).
// Запуск: npm run test:hh
import { HH_SEARCH_BASE } from "./config.js";
import { getProfile, searchVacancies } from "./hh.js";

const ctx = await getProfile("user1");
const page = await ctx.newPage();

try {
  await page.goto("https://hh.ru/", { waitUntil: "domcontentloaded", timeout: 45_000 });
  console.log("navigator.webdriver =", await page.evaluate(() => navigator.webdriver));
  const cookies = await ctx.cookies("https://hh.ru");
  console.log("залогинен hh.ru =", cookies.some((c) => c.name === "hhtoken" && !!c.value));

  console.log(`\nПоиск: ${HH_SEARCH_BASE}`);
  const { total, vacancies, nextPage } = await searchVacancies(2, { profile: "user1" });
  console.log(`Найдено всего: ${total}, в выдаче: ${vacancies.length}, курсор: ${nextPage}\n`);
  for (const v of vacancies.slice(0, 5)) {
    console.log(`- [${v.id}] ${v.title} | ${v.employer} | ${v.salary ?? "?"} ₽ | ${v.experience ?? "?"} | ${v.url}`);
  }
} finally {
  await page.close().catch(() => {});
  await ctx.close().catch(() => {});
}
