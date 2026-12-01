/**
 * Логин на hh.ru в браузере профиля (SMS-код). Открывает окно, ждёт реальный
 * логин (hhtoken с истинным сроком) до 10 минут, затем закрывает браузер.
 * Повторный запуск при уже выполненном логине завершится сразу.
 *
 * Запуск: npm run login:user1  /  npm run login:user2
 */
import "dotenv/config";
import { join } from "node:path";
import { chromium } from "playwright";
import { PROFILES_DIR } from "./config.js";

const name = process.argv[2];
if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
  console.error("Использование: tsx src/login.ts <имя профиля>");
  process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ctx = await chromium.launchPersistentContext(join(PROFILES_DIR, name), {
  headless: false,
  args: ["--disable-blink-features=AutomationControlled"],
});

// Критерий логина — кука hhtoken:
//  • реальный логин: hhtoken с длинным сроком (живёт после перезапуска браузера);
//  • анонимный визит на страницу входа: hh.ru тоже ставит hhtoken, но как
//    сессионную (expires=-1) — после закрытия браузера её нет.
// hhuid/crypted_id/domain_sid не подходят: ставятся и анонимам.
const findHt = (cookies: Array<{ name: string; value: string; expires?: number }>) =>
  cookies.find((c) => c.name === "hhtoken" && c.value);

// Быстрый путь: СОХРАНЁННЫЕ куки — до визита на страницы! Анонимная страница
// входа сразу ставит сессионный hhtoken, и проверить его «до визита» уже нельзя.
const persisted = await ctx.cookies("https://hh.ru").catch(() => []);
if (findHt(persisted)) {
  console.log(`Профиль ${name}: логин уже выполнен.`);
  await ctx.close();
  process.exit(0);
}

const page = await ctx.newPage();
await page
  .goto("https://hh.ru/autologin", { waitUntil: "domcontentloaded", timeout: 60_000 })
  .catch((e) => console.error("не удалось открыть hh.ru:", (e as Error).message));

console.log(`Профиль ${name}: войдите на hh.ru (SMS-код). Ожидание до 10 минут...`);
for (let i = 0; i < 300; i++) {
  const cookies = await ctx.cookies("https://hh.ru");
  const ht = findHt(cookies);
  // После реального логина hhtoken получает настоящий срок (а не -1)
  if (ht && ht.expires && ht.expires > Math.floor(Date.now() / 1000)) {
    console.log(`Профиль ${name}: логин выполнен! (сессия до ${new Date(ht.expires * 1000).toLocaleDateString("ru")})`);
    await ctx.close();
    process.exit(0);
  }
  await sleep(2000);
}
console.log(`Профиль ${name}: за 10 минут логина не было — закрываю браузер. Попробуйте снова.`);
await ctx.close();
process.exit(1);
