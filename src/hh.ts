import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { PROFILES_DIR, type SearchParams } from "./config.js";

export interface Vacancy {
  id: string;
  title: string;
  employer: string;
  salary: string | null; // например "250000"
  experience: string | null; // например "6+", "3-6"
  address: string | null;
  url: string;
}

export interface SearchResult {
  total: number | null;
  vacancies: Vacancy[]; // при opts.exclude — только НОВЫЕ (не из exclude)
}

export interface SearchOptions {
  /** Имя профиля hh.ru (папка в PROFILES_DIR). null = профиль владельца (user1). */
  profile?: string;
  /** Вакансии, которые уже отправляли: в результат их не включать. */
  exclude?: Set<string>;
  /** Остановиться, как только наберём столько новых (не сканировать лишние страницы). */
  freshLimit?: number;
}

/** hh.ru отдал не выдачу (капча/антибот). */
export class HhBlockedError extends Error {}

/** Браузерный профиль не запустился / занят. */
export class BrowserOfflineError extends Error {}

/**
 * Пул persistent-контекстов Playwright: один профиль = отдельный браузер
 * с сохранённым логин hh.ru. Запускается лениво при первом /next и живёт
 * до остановки бота (или закрытия окна пользователем — тогда перезапустится).
 */
const contexts = new Map<string, Promise<BrowserContext>>();

/** Запустить (лениво) браузер профиля. Каталог создаётся автоматически. */
export async function getProfile(profile: string): Promise<BrowserContext> {
  let p = contexts.get(profile);
  if (!p) {
    const dir = join(PROFILES_DIR, profile);
    p = (async () => {
      try {
        const ctx = await chromium.launchPersistentContext(dir, {
          headless: false,
          // Скрываем маркер автоматизации (navigator.webdriver)
          args: ["--disable-blink-features=AutomationControlled"],
        });
        ctx.on("close", () => {
          if (contexts.get(profile) === p) contexts.delete(profile);
        });
        return ctx;
      } catch (e) {
        if (contexts.get(profile) === p) contexts.delete(profile);
        const msg = (e as Error).message;
        if (/ProcessSingleton|Failed to create|singleton|lock/i.test(msg)) {
          throw new BrowserOfflineError(
            `профиль ${profile} занят: над ним уже открыт браузер. Закройте его окно и повторите /next.`,
          );
        }
        throw new BrowserOfflineError(`не удалось запустить браузер профиля ${profile}: ${msg.split("\n")[0]}`);
      }
    })();
    contexts.set(profile, p);
  }
  return p;
}

/** Закрыть все запущенные профили (при остановке бота). */
export async function closeAllProfiles(): Promise<void> {
  for (const p of contexts.values()) {
    await p.then((c) => c.close()).catch(() => {});
  }
  contexts.clear();
}

function searchUrl(p: SearchParams, page: number): string {
  const u = new URL("https://hh.ru/search/vacancy");
  if (p.query) u.searchParams.set("text", p.query);
  if (p.area) u.searchParams.set("area", p.area);
  if (p.salary > 0) u.searchParams.set("salary", String(p.salary));
  if (page > 0) u.searchParams.set("page", String(page));
  return u.toString();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function extractPage(page: Page): Promise<SearchResult> {
  const total = await page
    .locator("text=/Найдено\\s+\\d+\\s+ваканси/i")
    .first()
    .textContent({ timeout: 3000 })
    .then((t) => (t ? Number(/(\d+)/.exec(t)?.[1]) ?? null : null))
    .catch(() => null);

  // ВАЖНО: внутри колбэка не должно быть function-bindings (const f = () => ...)
  // и функций-аргументов: tsx/esbuild ломает сериализацию Playwright (__name / serialize).
  // Здесь собираем «сырые» данные, а чищаем пробелы на стороне Node.
  const raw = await page.$$eval("article[data-qa='vacancy-serp__vacancy']", (cards) =>
    cards.map((card) => {
        const link = card.querySelector("a[data-qa='serp-item__title']") as HTMLAnchorElement | null;
        const href = link?.getAttribute("href") ?? "";
        const id = /\/vacancy\/(\d+)/.exec(href)?.[1] ?? "";
        const datas = Array.from(card.querySelectorAll("data"));
        const rubIdx = datas.findIndex((d) => d.getAttribute("value") === "RUB");
        const expData = datas.find((d) => (d.textContent ?? "").trim().startsWith("Опыт"));
        return {
          id,
          title:
            card.querySelector("span[data-qa='serp-item__title-text']")?.textContent ??
            card.querySelector("a[data-qa='serp-item__title']")?.textContent ??
            "",
          employer:
            card.querySelector("[data-qa='vacancy-serp__vacancy-employer-text']")?.textContent ?? "",
          salary: rubIdx > 0 ? datas[rubIdx - 1].getAttribute("value") : null,
          experience: expData ? expData.getAttribute("value") : null,
          address: card.querySelector("[data-qa='vacancy-serp__vacancy-address']")?.textContent ?? "",
          url: id ? `https://hh.ru/vacancy/${id}` : href,
        };
    }),
  );

  const vacancies = raw.map((v) => ({
    ...v,
    title: v.title.replace(/\s+/g, " ").trim(),
    employer: v.employer.replace(/\s+/g, " ").trim(),
    address: v.address.replace(/\s+/g, " ").trim() || null,
  }));

  return { total, vacancies };
}

/**
 * Поиск вакансий в браузере профиля: страницы 0..maxPages-1, ранняя остановка
 * при наборе opts.freshLimit новых (не в opts.exclude).
 * Бросает HhBlockedError, если hh.ru не отдал выдачу (капча/антибот),
 * и BrowserOfflineError, если профиль не запустить.
 */
export async function searchVacancies(params: SearchParams, opts: SearchOptions = {}): Promise<SearchResult> {
  const ctx = await getProfile(opts.profile ?? "user1");
  const page = await ctx.newPage();
  const fresh: Vacancy[] = [];
  let total: number | null = null;
  try {
    for (let p = 0; p < params.maxPages; p++) {
      await page.goto(searchUrl(params, p), {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      // Выдача рендерится сервером, но даём странице немного догреться
      await page
        .waitForSelector("article[data-qa='vacancy-serp__vacancy']", { timeout: 15_000 })
        .catch(() => {});

      const res = await extractPage(page);
      if (res.vacancies.length === 0) {
        const title = await page.title();
        // Пустая выдача — это норм, всё остальное без карточек — подозрительно
        if (!/найдены|not found/i.test(title)) {
          throw new HhBlockedError(
            `hh.ru не отдал выдачу (стр. ${p + 1}): title="${title}" url=${page.url()}`,
          );
        }
        if (p === 0) total = res.total;
        break;
      }
      if (p === 0) total = res.total;

      if (opts.exclude) {
        // Только новые, и не больше freshLimit — дальше сканировать незачем
        for (const v of res.vacancies) {
          if (v.id && !opts.exclude.has(v.id)) fresh.push(v);
          if (opts.freshLimit && fresh.length >= opts.freshLimit) break;
        }
        if (opts.freshLimit && fresh.length >= opts.freshLimit) break;
      } else {
        fresh.push(...res.vacancies);
      }

      if (p < params.maxPages - 1) await sleep(2000 + Math.random() * 2500);
    }
    return { total, vacancies: fresh };
  } finally {
    await page.close().catch(() => {});
  }
}
