// Быстрый тест: запуск профиля user1, проверка логина и парсинг живой выдачи.
// Запуск: npm run test:hh
import { DEFAULT_SEARCH } from "./config.js";
import { getProfile, searchVacancies } from "./hh.js";

const ctx = await getProfile("user1");
const page = await ctx.newPage();

try {
  await page.goto("https://hh.ru/", { waitUntil: "domcontentloaded", timeout: 45_000 });
  console.log("navigator.webdriver =", await page.evaluate(() => navigator.webdriver));
  const cookies = await ctx.cookies("https://hh.ru");
  console.log("залогинен hh.ru =", cookies.some((c) => c.name === "hhuid" && !!c.value));

  console.log(`\nПоиск: «${DEFAULT_SEARCH.query}»`);
  const { total, vacancies } = await searchVacancies({ ...DEFAULT_SEARCH, maxPages: 1 }, { profile: "user1" });
  console.log(`Найдено всего: ${total}, в выдаче: ${vacancies.length}\n`);
  for (const v of vacancies.slice(0, 5)) {
    console.log(`- [${v.id}] ${v.title} | ${v.employer} | ${v.salary ?? "?"} ₽ | ${v.experience ?? "?"} | ${v.url}`);
  }
} finally {
  await page.close().catch(() => {});
  await ctx.close().catch(() => {});
}
