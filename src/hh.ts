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
  // Полные данные со страницы вакансии (наполняются в searchVacancies):
  // JSON (VacancyDetails), внутри в т.ч. HTML описания
  details?: string | null;
}

/** Всё, что есть на странице вакансии, кроме того, что уже в карточке поиска. */
export interface VacancyDetails {
  title: string | null;
  salaryText: string | null; // «до 200 000 ₽ за месяц, на руки»
  payFrequency: string | null; // «два раза в месяц»
  experience: string | null; // «3–6 лет», «не требуется»
  employmentType: string | null; // «Полная занятость»
  hiringFormats: string[] | null; // «Трудовой договор», «ГПХ с самозанятым…»
  schedule: string | null; // «5/2»
  workHours: string | null; // «8»
  workFormat: string | null; // «удалённо»
  address: string | null; // из блока «адрес + карта»
  description: string | null; // HTML описания
  skills: string[]; // li[data-qa='skills-element']
  companyName: string | null;
  companyRating: string | null; // «4,5»
  companyReviews: number | null; // из «4 отзыва»
  publishedAt: string | null; // ISO, из JSON-LD JobPosting
  expiresAt: string | null; // ISO, из JSON-LD JobPosting
  addressStreet: string | null; // улица из JSON-LD (если hh.ru указал)
}

export interface SearchResult {
  total: number | null; // «Найдено N вакансий» по фильтрам
  vacancies: Vacancy[]; // при opts.exclude — только НОВЫЕ (не из exclude)
  nextPage: number; // с какой страницы начать следующий запуск (курсор)
  detailsFailed: number; // сколько деталей НЕ собрали (страница не отдала контент)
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
  /**
   * Поток: вызывается для каждой НОВОЙ вакансии сразу после сбора её деталей —
   * вызывающий может сохранить/отправить её, не дожидаясь остального батча.
   * Ошибка колбэка пробрасывается наружу (поиск считается проваленным).
   */
  onVacancy?: (v: Vacancy) => Promise<void> | void;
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
 * hh.ru отдаёт ДВА варианта разметки страницы (A/B, зависит от режима
 * браузера): в «bloko» ключевые параметры — отдельные блоки с data-qa,
 * в «magritte» их НЕТ, а всё лежит одной строкой в тексте:
 * «Полная занятость · Опыт 3–6 лет · График 5/2 · Рабочие часы 8 · Трудовой договор ·».
 * Функция достаёт значения из такой строки; вызывается, когда data-qa якоря
 * не дали значения (в bloko анкоры есть и функция просто не находит строку).
 */
function parseKeyInfoLine(
  bodyText: string,
  title: string | null,
): Pick<VacancyDetails, "experience" | "employmentType" | "hiringFormats" | "schedule" | "workHours" | "workFormat"> {
  const out: { experience: string | null; employmentType: string | null; hiringFormats: string[] | null; schedule: string | null; workHours: string | null; workFormat: string | null } =
    { experience: null, employmentType: null, hiringFormats: null, schedule: null, workHours: null, workFormat: null };
  const lines = bodyText.split("\n").map((s) => s.trim()).filter(Boolean);
  const tIdx = title ? lines.findIndex((l) => l.startsWith(title)) : -1;
  if (tIdx < 0) return out;
  // «линия» = строка после заголовка с >=2 ключевыми словами и разделителем «·»
  const keywords = [/опыт/i, /график/i, /рабочие часы/i, /занятост/i, /договор/i, /гпх/i, /удалённ/i, /гибрид/i, /офис/i];
  for (const line of lines.slice(tIdx + 1, tIdx + 10)) {
    const hits = keywords.filter((re) => re.test(line)).length;
    const parts = line.split("·").map((s) => s.trim()).filter(Boolean);
    if (hits < 2 || parts.length < 2) continue;
    for (const p of parts) {
      let m: RegExpMatchArray | null;
      if ((m = p.match(/^Опыт(?: работы)?\s*:?\s*(.+)$/i))) out.experience = m[1];
      else if ((m = p.match(/^Тип занятости\s*:?\s*(.+)$/i))) out.employmentType = m[1];
      else if (/^(Полная|Частичная|Сменная|Подменная|Временная)(?: (занятость|работа))$/i.test(p)) out.employmentType = p;
      else if ((m = p.match(/^График\s*:?\s*(.+)$/i))) out.schedule = m[1];
      else if ((m = p.match(/^Рабочие часы\s*:?\s*(.+)$/i))) out.workHours = m[1];
      else if ((m = p.match(/^Формат(?: работы)?\s*:?\s*(.+)$/i))) out.workFormat = m[1];
      else if (/удалённ|гибрид|на территории работодателя|в офисе/i.test(p) && p.length < 40) out.workFormat = p;
      else if (/договор|гпх|самозанят/i.test(p) && p.length < 80) out.hiringFormats = [...(out.hiringFormats ?? []), p];
    }
    break; // в magritte это одна строка
  }
  return out;
}

/**
 * Полные данные вакансии со ЕЁ страницы: открываем в НОВОЙ вкладке того же
 * контекста (таб наследует куки/логин профиля — это и есть «Ctrl+клик», но
 * надёжнее, чем имитировать модификатор). Шапка страницы SSR (заголовок,
 * опыт, график, скиллы, описание, компания), ТОЛЬКО зарплатный блок
 * рендерится JS-ом — ждём его отдельно (если зарплата не указана, элемента
 * нет и мы просто дожидаемся 5-секундного таймаута).
 * Возвращает null, если страница не отдала контент (капча/таймаут): детали
 * не собраны, но сам поиск от этого не страдает.
 */
export async function fetchVacancyDetails(ctx: BrowserContext, id: string): Promise<VacancyDetails | null> {
  const tab = await ctx.newPage();
  try {
    await tab.goto(`https://hh.ru/vacancy/${id}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    // БЕЗ тега: hh.ru отдаёт два варианта разметки — в одном заголовок h1,
    // в другом div[role=heading] (проверено: зависит от режима браузера).
    await tab.waitForSelector("[data-qa='vacancy-title']", { timeout: 15_000 }).catch(() => {});
    // зарплата — после JS-хидрации; есть не у всех вакансий
    await tab.waitForSelector("[data-qa='vacancy-salary']", { timeout: 5_000 }).catch(() => {});

    // ВАЖНО: внутри колбэка НЕ должно быть function-bindings (const f = () => ...)
    // и функций-аргументов: tsx/esbuild (keepNames) вставляет __name(...), которого
    // нет в странице — ReferenceError. Поэтому всё инлайн (как в extractCards).
    const raw = await tab.evaluate(() => {
      let ld: any = null; // JobPosting из JSON-LD (даты, улица, фолбэк description)
      for (const s of Array.from(document.querySelectorAll("script[type='application/ld+json']"))) {
        try {
          const o = JSON.parse(s.textContent ?? "");
          if (o && o["@type"] === "JobPosting") {
            ld = o;
            break;
          }
        } catch {
          // битый скрипт — пропускаем
        }
      }
      const formats = Array.from(document.querySelectorAll("[data-qa='vacancy-hiring-formats'] li"));
      const reviews = (document.querySelector(
        "[data-qa='employer-review-small-widget-review-count-action']",
      )?.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim();
      return {
        title: (document.querySelector("[data-qa='vacancy-title']")?.textContent ?? "").replace(/\s+/g, " ").trim() || null,
        salaryText: (document.querySelector("[data-qa='vacancy-salary']")?.textContent ?? "").replace(/\s+/g, " ").trim() || null,
        // «Выплаты: два раза в месяц» (bloko) и «Выплаты 2 раза в месяц» (magritte)
        payFrequency: (document.querySelector("[data-qa='compensation-frequency-text']")?.textContent ?? "")
          .replace(/\s+/g, " ").trim().replace(/^Выплаты\s*:?\s*/i, "") || null,
        experience: (document.querySelector("[data-qa='vacancy-experience']")?.textContent ?? "").replace(/\s+/g, " ").trim() || null,
        employmentType: (document.querySelector("[data-qa='common-employment-text']")?.textContent ?? "")
          .replace(/\s+/g, " ").trim().replace(/^Тип занятости\s*/i, "") || null,
        hiringFormats: formats.length
          ? formats.map((li) => (li.textContent ?? "").replace(/\s+/g, " ").trim().replace(/^·\s*/, ""))
          : null,
        schedule: (document.querySelector("[data-qa='work-schedule-by-days-text']")?.textContent ?? "")
          .replace(/\s+/g, " ").trim().replace(/^График\s*:?\s*/i, "") || null,
        workHours: (document.querySelector("[data-qa='working-hours-text']")?.textContent ?? "")
          .replace(/\s+/g, " ").trim().replace(/^Рабочие часы\s*:?\s*/i, "") || null,
        workFormat: (document.querySelector("[data-qa='work-formats-text']")?.textContent ?? "")
          .replace(/\s+/g, " ").trim().replace(/^Формат( работы)?\s*:?\s*/i, "") || null,
        // в magritte якорь несёт и подписку: «Где предстоит работать Москва»
        address: (document.querySelector("[data-qa='vacancy-address-with-map']")?.textContent ?? "")
          .replace(/\s+/g, " ").trim().replace(/^Где предстоит работать\s*/i, "") || null,
        description: document.querySelector("[data-qa='vacancy-description']")?.innerHTML || ld?.description || null,
        skills: Array.from(document.querySelectorAll("li[data-qa='skills-element']"))
          .map((li) => (li.textContent ?? "").replace(/\s+/g, " ").trim())
          .filter(Boolean),
        companyName: (document.querySelector("a[data-qa='vacancy-company-name']")?.textContent ?? "").replace(/\s+/g, " ").trim() || null,
        companyRating: (document.querySelector("[data-qa='employer-review-small-widget-total-rating']")?.textContent ?? "").replace(/\s+/g, " ").trim() || null,
        companyReviews: /\d/.test(reviews) ? Number(reviews.match(/\d+/)?.[0]) : null,
        publishedAt: ld?.datePosted || null,
        expiresAt: ld?.validThrough || null,
        addressStreet: ld?.jobLocation?.address?.streetAddress || null,
        // Весь видимый текст — для разбора «линии ключевых параметров»
        // magritte-варианта (см. parseKeyInfoLine). Не кладём в БД.
        bodyText: document.body.innerText,
      };
    });

    if (!raw.title) {
      const t = await tab.title();
      console.warn(
        `[hh] вакансия ${id}: страница не отдала заголовок (title="${t}", url=${tab.url()}) — детали не собраны`,
      );
      return null;
    }
    const { bodyText, ...rest } = raw;
    const kinfo = parseKeyInfoLine(bodyText, rest.title);
    return {
      ...rest,
      experience: rest.experience ?? kinfo.experience,
      employmentType: rest.employmentType ?? kinfo.employmentType,
      hiringFormats: rest.hiringFormats ?? kinfo.hiringFormats,
      schedule: rest.schedule ?? kinfo.schedule,
      workHours: rest.workHours ?? kinfo.workHours,
      // нормализуем регистр: magritte «Удалённо», bloko «удалённо»
      workFormat: (rest.workFormat ?? kinfo.workFormat)?.toLowerCase() ?? null,
    } as VacancyDetails;
  } catch (e) {
    console.warn(`[hh] вакансия ${id}: не удалось собрать детали: ${(e as Error).message.split("\n")[0]}`);
    return null;
  } finally {
    await tab.close().catch(() => {});
  }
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
 * Для каждой новой вакансии отдельно открываем её страницу (новый таб) и
 * собираем полные данные (details, JSON) — см. fetchVacancyDetails.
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

    // 4) Полные данные: для каждой НОВОЙ вакансии открываем её страницу в
    //    отдельном табе того же контекста (только новые — они и уходят в /next
    //    и в БД; fresh.length ≤ freshLimit). С паузами — как листание.
    let detailsFailed = 0;
    for (const v of fresh) {
      await humanDelay();
      const d = await fetchVacancyDetails(ctx, v.id);
      if (d) {
        v.details = JSON.stringify(d);
      } else {
        detailsFailed++;
      }
      // Поток: передаём вакансию сразу (БД/Telegram), не дожидаясь батча
      if (opts.onVacancy) await opts.onVacancy(v);
    }
    return { total, vacancies: fresh, nextPage: cursor, detailsFailed };
  } finally {
    await page.close().catch(() => {});
  }
}
