import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { HH_CARDS_PER_PAGE, HH_SEARCH_BASE, PROFILES_DIR } from "./config.js";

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
  total: number | null; // «Найдено N вакансий» по фильтрам
  vacancies: Vacancy[]; // при opts.exclude — только НОВЫЕ (не из exclude)
  nextPage: number; // с какой страницы начать следующий запуск (курсор)
}

export interface SearchOptions {
  /** Имя профиля hh.ru (папка в PROFILES_DIR). null = профиль владельца (user1). */
  profile?: string;
  /** Вакансии, которые уже отправляли: в результат их не включать. */
  exclude?: Set<string>;
  /** Остановиться, как только наберём столько новых (не сканировать лишнее). */
  freshLimit?: number;
  /** С какой страницы начать (курсор из прошлого запуска). 0 = первая. */
  startPage?: number;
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const CARD_SEL = "article[data-qa='vacancy-serp__vacancy']";

/**
 * Случайная пауза перед переходом на другую страницу — чтобы листание
 * не выглядело как серию мгновенных запросов.
 */
function humanDelay(): Promise<void> {
  return sleep(1500 + Math.random() * 3000); // 1.5–4.5 с
}

/** Прямой URL страницы как фолбэк (без search_session_id — проверено, работает). */
function directPageUrl(page: number): string {
  return page > 0 ? `${HH_SEARCH_BASE}&page=${page}` : HH_SEARCH_BASE;
}

/**
 * Дождаться полной отрисовки выдачи: hh.ru сначала рендерит ~20 карточек,
 * остальные подгружаются ещё примерно за 1 с (по таймеру, не по скроллу).
 * Ждём, пока счётчик достигнет ожидаемого (expected), либо перестанет меняться
 * 1.5 с (последняя страница, total неизвестен). Таймаут 15 с.
 */
async function waitForCards(page: Page, expected: number | null): Promise<number> {
  const t0 = Date.now();
  let last = -1;
  let lastChangedAt = t0;
  while (Date.now() - t0 < 15_000) {
    const n = await page.locator(CARD_SEL).count();
    if (expected !== null && n >= expected) return n;
    if (n !== last) {
      last = n;
      lastChangedAt = Date.now();
    } else if (n > 0 && Date.now() - lastChangedAt > 1_500) {
      return n;
    }
    await sleep(400);
  }
  return last;
}

/** Заголовок «Найдено N вакансий» (есть в сайдбаре на каждой странице). */
async function readTotal(page: Page): Promise<number | null> {
  return page
    .locator("text=/Найдено\\s+\\d+\\s+ваканси/i")
    .first()
    .textContent({ timeout: 3000 })
    .then((t) => (t ? Number(/(\d+)/.exec(t)?.[1]) ?? null : null))
    .catch(() => null);
}

/**
 * Ссылка на следующую страницу из пагинации внизу (как человек кликает):
 *  1. стрелка «вперёд» a[data-qa='pager-next'] — есть, когда страниц много;
 *  2. иначе номер следующей страницы a[data-qa='pager-page'] (href уже несёт
 *     search_session_id + hhtmFrom — ровно то, что отдаёт hh.ru).
 * Null — ссылки нет (последняя страница / разметка изменилась).
 */
async function nextPageHref(page: Page, pageNum: number): Promise<string | null> {
  const arrow = page.locator("a[data-qa='pager-next']").first();
  if (await arrow.count()) {
    const h = await arrow.getAttribute("href");
    if (h) return h;
  }
  // ВАЖНО: внутри колбэка нет function-bindings и функций-аргументов —
  // tsx/esbuild ломает сериализацию Playwright (__name / serialize).
  const hrefs = await page.$$eval("a[data-qa='pager-page']", (els) =>
    els.map((el) => el.getAttribute("href") ?? ""),
  );
  for (const h of hrefs) {
    const m = /(?:[?&])page=(\d+)/.exec(h);
    if (m && Number(m[1]) === pageNum + 1) return h;
  }
  return null;
}

/**
 * Открыть url и дождаться полной отрисовки выдачи.
 * Возвращает сколько карточек на странице (0 — конец выдачи / блок).
 */
async function openSearchPage(page: Page, url: string, expected: number | null): Promise<number> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  return waitForCards(page, expected);
}

/**
 * Карточки со страницы. Выдача рендерится сервером, до отрисовки всех
 * карточек должно пройти waitForCards.
 */
async function extractCards(page: Page): Promise<Vacancy[]> {
  // ВАЖНО: внутри колбэка не должно быть function-bindings (const f = () => ...)
  // и функций-аргументов: tsx/esbuild ломает сериализацию Playwright (__name / serialize).
  // Здесь собираем «сырые» данные, а чищаем пробелы на стороне Node.
  const raw = await page.$$eval(CARD_SEL, (cards) =>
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

  return raw.map((v) => ({
    ...v,
    title: v.title.replace(/\s+/g, " ").trim(),
    employer: v.employer.replace(/\s+/g, " ").trim(),
    address: v.address.replace(/\s+/g, " ").trim() || null,
  }));
}

/** Ожидаемое число карточек на странице, если total известен (0 — за концом выдачи). */
function expectedCards(total: number | null, pageNum: number): number | null {
  if (total === null) return null;
  return Math.max(0, Math.min(HH_CARDS_PER_PAGE, total - pageNum * HH_CARDS_PER_PAGE));
}

/**
 * Лёгкая сверка выдачи для /stats: открыть первую страницу базового поиска и
 * почитать счётчик «Найдено N вакансий» (он в SSR). Карточки не парсим,
 * курсор не трогаем. Null — если hh.ru не отдал счётчик.
 */
export async function peekTotal(profile: string): Promise<number | null> {
  const ctx = await getProfile(profile);
  const page = await ctx.newPage();
  try {
    await page.goto(HH_SEARCH_BASE, { waitUntil: "domcontentloaded", timeout: 45_000 });
    let total = await readTotal(page);
    if (total === null) {
      await sleep(1500);
      total = await readTotal(page);
    }
    return total;
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Поиск вакансий в браузере профиля: фиксированные фильтры (HH_SEARCH_BASE),
 * страницы startPage…startPage+maxPages-1, ранняя остановка при наборе
 * opts.freshLimit новых (не в opts.exclude). Навигация — только по ссылкам
 * пагинации внизу (href с search_session_id), прямой url — лишь фолбэк.
 * Бросает HhBlockedError, если hh.ru не отдал выдачу (капча/антибот),
 * и BrowserOfflineError, если профиль не запустить.
 */
export async function searchVacancies(
  maxPages: number,
  opts: SearchOptions = {},
): Promise<SearchResult> {
  const ctx = await getProfile(opts.profile ?? "user1");
  const page = await ctx.newPage();
  const fresh: Vacancy[] = [];
  let total: number | null = null;
  const start = Math.max(0, opts.startPage ?? 0);
  let cursor = start; // страница для следующего запуска
  try {
    // 1) Открываем первую страницу базовой ссылкой (без page=).
    let url = HH_SEARCH_BASE;
    let atPage = 0;
    await openSearchPage(page, url, null);

    // 2) Если продолжаем с более глубокой страницы — добираемся кликами по
    //    пагинации (как человек), промежуточные страницы не парсим.
    while (atPage < start) {
      const href = await nextPageHref(page, atPage);
      await humanDelay();
      if (href) {
        url = new URL(href, page.url()).toString();
      } else {
        // цепочка оборвалась (конец выдачи / разметка изменилась) — прямой url
        url = directPageUrl(start);
      }
      const n = await openSearchPage(page, url, null);
      if (!href || n === 0) break; // дальше идти некуда
      atPage++;
    }

    // 3) Сканируем до maxPages страниц, пока не наберём freshLimit новых.
    for (let i = 0; i < maxPages; i++) {
      const pageNum = atPage + i;
      if (i > 0) {
        const href = await nextPageHref(page, pageNum - 1);
        await humanDelay();
        url = href ? new URL(href, page.url()).toString() : directPageUrl(pageNum);
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      }
      // total берём до ожидания карточек — он сразу в SSR и нужен для expected
      const t = await readTotal(page);
      if (total === null) total = t;
      const n = await waitForCards(page, expectedCards(total, pageNum));
      if (n === 0) {
        const title = await page.title();
        // Пустая выдача — это норм, всё остальное без карточек — подозрительно
        if (!/найдены|not found/i.test(title)) {
          throw new HhBlockedError(
            `hh.ru не отдал выдачу (стр. ${pageNum + 1}): title="${title}" url=${page.url()}`,
          );
        }
        cursor = pageNum + 1; // за концом выдачи
        break;
      }

      const cards = await extractCards(page);
      // Только новые, и не больше freshLimit — дальше сканировать незачем
      for (const v of cards) {
        if (!v.id || (opts.exclude && opts.exclude.has(v.id))) continue;
        fresh.push(v);
        if (opts.freshLimit && fresh.length >= opts.freshLimit) break;
      }
      if (opts.freshLimit && fresh.length >= opts.freshLimit) {
        cursor = pageNum; // остановились посреди страницы — следующая попытка с неё же
        break;
      }
      cursor = pageNum + 1; // страница разобрана полностью
    }
    return { total, vacancies: fresh, nextPage: cursor };
  } finally {
    await page.close().catch(() => {});
  }
}
