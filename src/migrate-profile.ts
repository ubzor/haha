/**
 * Разовая миграция: перенос куков hh.ru из profiles/user1-cookies.json
 * (вытянуты через CDP из работающего snap-браузера) в новый playwright-профиль user1.
 * Проверяет, что hh.ru принял сессию, и удаляет файл куков.
 *
 * Запуск: npm run migrate:profile
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { PROFILES_DIR } from "./config.js";

const COOKIE_FILE = join(PROFILES_DIR, "user1-cookies.json");

interface RawCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
}

const SAME_SITE: Record<string, "Strict" | "Lax" | "None"> = { Strict: "Strict", Lax: "Lax", None: "None" };

async function main(): Promise<void> {
  if (!existsSync(COOKIE_FILE)) {
    throw new Error(`файла ${COOKIE_FILE} нет — сначала вытяните куки из snap-браузера (CDP 9222)`);
  }
  const raw = JSON.parse(readFileSync(COOKIE_FILE, "utf8")) as RawCookie[];
  console.log(`Куков для импорта: ${raw.length}`);

  const ctx = await chromium.launchPersistentContext(join(PROFILES_DIR, "user1"), {
    headless: false,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  try {
    await ctx.addCookies(
      raw.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path ?? "/",
        secure: c.secure ?? false,
        httpOnly: c.httpOnly ?? false,
        sameSite: SAME_SITE[c.sameSite ?? ""] ?? "Lax",
        expires: c.expires && c.expires > 0 ? Math.floor(c.expires) : -1,
      })),
    );

    // Проверка: открыть hh.ru и убедиться, что сервер признал сессию
    const page = await ctx.newPage();
    await page.goto("https://hh.ru/", { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(6000);
    const cookies = await ctx.cookies("https://hh.ru");
    // hhuid не индикатор (ставится и анонимам) — смотрим hhtoken с реальным сроком
    const now = Math.floor(Date.now() / 1000);
    const ok = cookies.some((c) => c.name === "hhtoken" && c.value && (c.expires ?? -1) > now);
    if (ok) {
      console.log("Сессия жива — профиль user1 готов, логин по SMS не нужен.");
    } else {
      console.log("⚠️ hh.ru не принял сессию (hhuid пуст) — выполните: npm run login:user1");
    }
  } finally {
    await ctx.close();
  }
  unlinkSync(COOKIE_FILE);
  console.log("Файл куков удалён (импорт завершён).");
}

main().catch((e) => {
  console.error("[migrate:profile]", (e as Error).message);
  process.exit(1);
});
