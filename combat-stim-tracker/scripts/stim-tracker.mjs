/**
 * Combat Stimulant & Addiction Tracker
 * Совместимость: Foundry VTT v14.x + dnd5e 6.x
 */

const MODULE_ID = "combat-stim-tracker";
const WIDGET_ID = "combat-stim-floating-widget";
const POS_STORAGE_KEY = `${MODULE_ID}-widget-pos`;

const DEFAULT_STATE = {
  addiction: 15,       // 0..100 — общая зависимость
  saturation: 100,     // 0..100 — насыщение (0 = ломка, <=35 = тяга)
  overdoseRisk: 0,     // 0..100 — риск передозировки
  doses: 4,            // запас доз у персонажа
  sobrietyDays: 0,     // отдыхов без срыва
  status: "clean",     // clean | stimmed | craving | withdrawal | overdose | suppressed
  lastMinigame: -1,    // индекс последней мини-игры для чередования
  pendingCraving: null,// { id, reason, ts } — триггер приступа от Мастера
  lastRestTs: 0,
  history: []          // последние события
};

const STAGES = [
  { min: 0,  max: 19, label: "Чист / Лёгкий интерес", color: "#58d68d", diff: 0.85 },
  { min: 20, max: 39, label: "Привычка",              color: "#5dade2", diff: 1.00 },
  { min: 40, max: 59, label: "Зависимость",           color: "#f5b041", diff: 1.20 },
  { min: 60, max: 79, label: "Тяжёлая зависимость",   color: "#eb984e", diff: 1.40 },
  { min: 80, max: 100, label: "На грани срыва",       color: "#e74c3c", diff: 1.65 }
];

const STATUS_META = {
  clean:      { label: "Норма",             icon: "fa-solid fa-heart-pulse",     cls: "state-clean" },
  stimmed:    { label: "Под стимулятором",  icon: "fa-solid fa-bolt",            cls: "state-stimmed" },
  suppressed: { label: "Тяга подавлена",    icon: "fa-solid fa-shield-halved",   cls: "state-suppressed" },
  craving:    { label: "Тяга",              icon: "fa-solid fa-triangle-exclamation", cls: "state-craving" },
  withdrawal: { label: "Ломка (Отравлен)",  icon: "fa-solid fa-skull-crossbones", cls: "state-withdrawal" },
  overdose:   { label: "Передозировка!",    icon: "fa-solid fa-radiation",       cls: "state-overdose" }
};

let trackerApp = null;
let lastSeenCravingId = null;

// =============================================================================
// УТИЛИТЫ И ДОСТУП
// =============================================================================

function clamp(val, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(Number(val) || 0)));
}

function getStage(addiction) {
  const a = clamp(addiction, 0, 100);
  return STAGES.find((s) => a >= s.min && a <= s.max) ?? STAGES[0];
}

function getStimName() {
  return game.settings.get(MODULE_ID, "stimName") || "«Хлад-9»";
}

function getTargetUserId() {
  return game.settings.get(MODULE_ID, "targetUserId") || "";
}

function getTargetActor() {
  const actorId = game.settings.get(MODULE_ID, "targetActorId");
  if (!actorId) return null;
  return game.actors.get(actorId) ?? null;
}

function canAccessTracker() {
  if (game.user.isGM) return true;
  const targetId = getTargetUserId();
  return Boolean(targetId && game.user.id === targetId);
}

function getWhisperRecipients() {
  const ids = new Set();
  for (const u of game.users) {
    if (u.isGM) ids.add(u.id);
  }
  const targetId = getTargetUserId();
  if (targetId && game.users.get(targetId)) ids.add(targetId);
  return Array.from(ids);
}

async function sendSecretChat(title, bodyHtml, tone = "neutral") {
  const borderColors = {
    neutral: "#4ea8de",
    stim: "#00e5ff",
    warn: "#f39c12",
    danger: "#e74c3c",
    success: "#2ecc71"
  };
  const color = borderColors[tone] ?? borderColors.neutral;
  await ChatMessage.create({
    whisper: getWhisperRecipients(),
    speaker: { alias: `Стимулятор ${getStimName()}` },
    content: `
      <div style="border-left: 3px solid ${color}; padding: 6px 10px; background: rgba(12,16,24,0.85); color: #e6edf3; border-radius: 4px; font-size: 13px;">
        <div style="font-weight: 700; color: ${color}; margin-bottom: 4px;">${title}</div>
        <div>${bodyHtml}</div>
      </div>`
  });
}

function getActorState(actor) {
  if (!actor) return foundry.utils.deepClone(DEFAULT_STATE);
  const raw = actor.getFlag(MODULE_ID, "state");
  return foundry.utils.mergeObject(foundry.utils.deepClone(DEFAULT_STATE), raw ?? {}, { inplace: false });
}

async function saveActorState(actor, patch, logEntry = null) {
  const state = getActorState(actor);
  const next = foundry.utils.mergeObject(state, patch, { inplace: false });
  next.addiction = clamp(next.addiction, 0, 100);
  next.saturation = clamp(next.saturation, 0, 100);
  next.overdoseRisk = clamp(next.overdoseRisk, 0, 100);
  next.doses = Math.max(0, Math.round(Number(next.doses) || 0));
  next.sobrietyDays = Math.max(0, Math.round(Number(next.sobrietyDays) || 0));

  if (logEntry) {
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const hist = Array.isArray(next.history) ? [...next.history] : [];
    hist.unshift(`[${time}] ${logEntry}`);
    next.history = hist.slice(0, 8);
  }

  await actor.setFlag(MODULE_ID, "state", next);
  return next;
}

// =============================================================================
// ACTIVE EFFECTS (НАТИВНО ПОД FOUNDRY v14 + DND5E 6.1.2)
// =============================================================================

function makeEffectChange(key, changeType, value) {
  if (CONST.ACTIVE_EFFECT_CHANGE_TYPES) {
    return { key, type: changeType, value: String(value) };
  }
  const legacyModes = { add: 2, upgrade: 4, override: 5 };
  return { key, mode: legacyModes[changeType] ?? 2, value: String(value) };
}

async function clearStimEffects(actor, onlyTypes = null) {
  if (!actor) return;
  const ids = actor.effects
    .filter((e) => {
      const t = e.flags?.[MODULE_ID]?.effectType;
      if (!t) return false;
      return onlyTypes ? onlyTypes.includes(t) : true;
    })
    .map((e) => e.id);
  if (ids.length) {
    await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
  }
}

async function syncDndEffects(actor, state, { forcedDouble = false } = {}) {
  if (!actor || !game.settings.get(MODULE_ID, "autoApplyEffects")) return;
  const stimName = getStimName();
  const level = Number(actor.system?.details?.level ?? 1);

  await clearStimEffects(actor);

  if (state.status === "stimmed") {
    const speedBonus = forcedDouble ? 15 : 10;
    const changes = [
      makeEffectChange("system.attributes.movement.walk", "add", speedBonus),
      makeEffectChange("system.traits.ci.value", "add", "frightened")
    ];
    if (forcedDouble) {
      changes.push(makeEffectChange("system.traits.ci.value", "add", "charmed"));
    }

    await actor.createEmbeddedDocuments("ActiveEffect", [{
      name: forcedDouble ? `${stimName}: Форсаж` : `${stimName}: Притупление`,
      img: "icons/svg/lightning.svg",
      origin: actor.uuid,
      description: forcedDouble
        ? `<p>Двойная доза боевого стимулятора. Эмоции и боль отключены: <strong>+${speedBonus} фт скорости</strong>, иммунитет к <strong>Испугу</strong> и <strong>Очарованию</strong>, временные хиты.</p>`
        : `<p>Боевой стимулятор притупляет страх и боль: <strong>+${speedBonus} фт скорости</strong>, иммунитет к <strong>Испугу</strong>, временные хиты.</p>`,
      changes,
      flags: { [MODULE_ID]: { effectType: "stim", forcedDouble } }
    }]);

    const grantTemp = (forcedDouble ? 10 : 5) + level;
    const currentTemp = Number(actor.system?.attributes?.hp?.temp ?? 0);
    if (grantTemp > currentTemp) {
      await actor.update({ "system.attributes.hp.temp": grantTemp });
    }
  } else if (state.status === "withdrawal") {
    const severe = state.addiction >= 60;
    const changes = severe
      ? [makeEffectChange("system.attributes.movement.walk", "add", "-5")]
      : [];

    await actor.createEmbeddedDocuments("ActiveEffect", [{
      name: `Ломка от ${stimName} (Отравлен)`,
      img: "icons/svg/poison.svg",
      origin: actor.uuid,
      statuses: ["poisoned"],
      description: severe
        ? `<p>Тяжёлая ломка: персонаж считается <strong>Отравленным</strong> (помеха на атаки и проверки характеристик), а тремор снижает скорость на <strong>5 фт</strong>.</p>`
        : `<p>Ломка: озноб, тремор и вспышка боли. Персонаж считается <strong>Отравленным</strong> (помеха на атаки и проверки характеристик).</p>`,
      changes,
      flags: { [MODULE_ID]: { effectType: "withdrawal" } }
    }]);
  } else if (state.status === "overdose") {
    await actor.createEmbeddedDocuments("ActiveEffect", [{
      name: `Передозировка ${stimName}`,
      img: "icons/svg/skull.svg",
      origin: actor.uuid,
      statuses: ["poisoned"],
      description: `<p>Острая интоксикация стимулятором: состояние <strong>Отравлен</strong> и <strong>+1 уровень Истощения</strong>.</p>`,
      changes: [],
      flags: { [MODULE_ID]: { effectType: "overdose" } }
    }]);

    const curExh = Number(actor.system?.attributes?.exhaustion ?? 0);
    await actor.update({ "system.attributes.exhaustion": Math.min(6, curExh + 1) });
  }
}

// =============================================================================
// ИГРОВЫЕ ДЕЙСТВИЯ
// =============================================================================

async function takeDose(actor, { doubleDose = false } = {}) {
  const state = getActorState(actor);
  const cost = doubleDose ? 2 : 1;
  const stimName = getStimName();

  if (state.doses < cost) {
    ui.notifications.warn(`Недостаточно доз ${stimName} (нужно ${cost}, в наличии ${state.doses}).`);
    return;
  }

  const alreadyStimmed = state.status === "stimmed";
  const addRisk = doubleDose ? 48 : (alreadyStimmed ? 38 : 24);
  const newRisk = clamp(state.overdoseRisk + addRisk, 0, 100);
  const addAddiction = doubleDose ? 14 : 7;

  // Проверка на передозировку: если риск выше порога (при обычной дозе >45%, при двойной >30%)
  const odThreshold = doubleDose ? 30 : 45;
  let isOverdose = false;
  let odRoll = null;

  if (newRisk > odThreshold) {
    const chance = Math.min(90, Math.round((newRisk - odThreshold) * 1.45));
    odRoll = Math.floor(Math.random() * 100) + 1;
    if (odRoll <= chance) isOverdose = true;
  }

  if (isOverdose) {
    const next = await saveActorState(actor, {
      doses: state.doses - cost,
      addiction: state.addiction + addAddiction + 4,
      saturation: 100,
      overdoseRisk: newRisk,
      sobrietyDays: 0,
      status: "overdose",
      pendingCraving: null
    }, `Передозировка! (бросок ${odRoll}, риск ${newRisk}%)`);

    await syncDndEffects(actor, next);
    await sendSecretChat(
      `ПЕРЕДОЗИРОВКА — ${actor.name}`,
      `Организм не выдержал ${doubleDose ? "двойную дозу" : "повторную дозу"} <strong>${stimName}</strong>!<br>
       • Наложено состояние <strong>Отравлен</strong> и <strong>+1 Истощение</strong>.<br>
       • Зависимость: <strong>${next.addiction}%</strong>, риск передоза: <strong>${next.overdoseRisk}%</strong>.`,
      "danger"
    );
    return;
  }

  const level = Number(actor.system?.details?.level ?? 1);
  const tempHp = (doubleDose ? 10 : 5) + level;
  const next = await saveActorState(actor, {
    doses: state.doses - cost,
    addiction: state.addiction + addAddiction,
    saturation: 100,
    overdoseRisk: newRisk,
    sobrietyDays: 0,
    status: "stimmed",
    pendingCraving: null
  }, doubleDose ? `Принята двойная доза (+${tempHp} врем. ХП)` : `Принята доза (+${tempHp} врем. ХП)`);

  await syncDndEffects(actor, next, { forcedDouble: doubleDose });
  await sendSecretChat(
    `${actor.name} принимает ${stimName}${doubleDose ? " (ФОРСАЖ)" : ""}`,
    `Холодная волна отключает боль и страх.<br>
     • Бафф: <strong>+${doubleDose ? 15 : 10} фт скорости</strong>, <strong>${tempHp} врем. ХП</strong>, иммунитет к <strong>Испугу</strong>${doubleDose ? " и <strong>Очарованию</strong>" : ""}.<br>
     • Зависимость: <strong>${next.addiction}%</strong> | Риск передоза: <strong>${next.overdoseRisk}%</strong> | Осталось доз: <strong>${next.doses}</strong>.`,
    "stim"
  );
}

async function endStimCrash(actor) {
  const state = getActorState(actor);
  if (state.status !== "stimmed") return;
  const drop = 20 + Math.floor(state.addiction * 0.25);
  const newSat = clamp(state.saturation - drop, 0, 100);
  const nextStatus = (state.addiction >= 25 && newSat <= 35) ? "craving" : "clean";

  const next = await saveActorState(actor, {
    saturation: newSat,
    status: nextStatus
  }, `Спад стимулятора (насыщение ${newSat}%)`);

  await syncDndEffects(actor, next);
  await sendSecretChat(
    `Откат ${getStimName()} — ${actor.name}`,
    `Действие стимулятора прошло, чувства и боль возвращаются.<br>
     • Насыщение: <strong>${next.saturation}%</strong> (${STATUS_META[next.status].label}).`,
    nextStatus === "craving" ? "warn" : "neutral"
  );
}

async function processRest(actor, isLongRest) {
  const state = getActorState(actor);
  const now = Date.now();
  if (now - (state.lastRestTs || 0) < 3000) return;

  if (!isLongRest) {
    // Короткий отдых: завершает активный приход и чуть снижает риск передоза
    const patch = {
      overdoseRisk: clamp(state.overdoseRisk - 15, 0, 100),
      lastRestTs: now
    };
    let log = "Короткий отдых (риск передоза -15%)";
    if (state.status === "stimmed") {
      patch.saturation = clamp(state.saturation - 20, 0, 100);
      patch.status = (state.addiction >= 25 && patch.saturation <= 35) ? "craving" : "clean";
      log = "Короткий отдых: спад стимулятора";
    }
    const next = await saveActorState(actor, patch, log);
    await syncDndEffects(actor, next);
    return;
  }

  // Долгий отдых
  const satLoss = 25 + Math.floor(state.addiction * 0.45);
  const newSat = clamp(state.saturation - satLoss, 0, 100);
  const newRisk = clamp(state.overdoseRisk - 45, 0, 100);

  let newSobriety = state.sobrietyDays;
  let newAddiction = state.addiction;
  let newStatus = "clean";

  if (state.status !== "stimmed" && state.status !== "overdose") {
    newSobriety += 1;
    if (newSobriety % 2 === 0 && newAddiction > 0) {
      newAddiction = clamp(newAddiction - 3, 0, 100);
    }
  }

  if (newAddiction >= 15) {
    if (newSat <= 0) {
      newStatus = "withdrawal";
    } else if (newSat <= 35) {
      newStatus = "craving";
    }
  }

  const next = await saveActorState(actor, {
    saturation: newSat,
    overdoseRisk: newRisk,
    sobrietyDays: newSobriety,
    addiction: newAddiction,
    status: newStatus,
    pendingCraving: null,
    lastRestTs: now
  }, `Долгий отдых → ${STATUS_META[newStatus].label}`);

  await syncDndEffects(actor, next);
  await sendSecretChat(
    `Долгий отдых — ${actor.name}`,
    `• Состояние: <strong>${STATUS_META[next.status].label}</strong><br>
     • Насыщение: <strong>${next.saturation}%</strong> | Зависимость: <strong>${next.addiction}%</strong> | Трезвость: <strong>${next.sobrietyDays} дн.</strong>` +
     (next.status === "withdrawal" ? `<br><strong>Началась ломка!</strong> Наложено состояние <em>Отравлен</em>. Можно принять дозу или попробовать сдержаться через скилчек.` : ""),
    next.status === "withdrawal" ? "danger" : (next.status === "craving" ? "warn" : "neutral")
  );
}

// =============================================================================
// ПЛАВАЮЩАЯ ИКОНКА-ВИДЖЕТ (ВИДНА ТОЛЬКО ИГРОКУ И МАСТЕРУ)
// =============================================================================

function removeFloatingWidget() {
  document.getElementById(WIDGET_ID)?.remove();
}

function updateFloatingWidget() {
  if (!canAccessTracker()) {
    removeFloatingWidget();
    return;
  }

  let el = document.getElementById(WIDGET_ID);
  if (!el) {
    el = document.createElement("div");
    el.id = WIDGET_ID;
    el.innerHTML = `
      <div class="cst-widget-icon"><i class="fa-solid fa-syringe"></i></div>
      <div class="cst-widget-badge" style="display:none;">!</div>
    `;

    // Восстанавливаем сохранённую позицию
    try {
      const saved = JSON.parse(localStorage.getItem(POS_STORAGE_KEY) || "null");
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        el.style.left = `${saved.left}px`;
        el.style.top = `${saved.top}px`;
      } else {
        el.style.left = "110px";
        el.style.top = "80px";
      }
    } catch {
      el.style.left = "110px";
      el.style.top = "80px";
    }

    // Перетаскивание + клик
    let dragging = false;
    let moved = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = el.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      el.setPointerCapture(e.pointerId);
    });

    el.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) > 5) moved = true;
      if (!moved) return;
      const maxL = window.innerWidth - el.offsetWidth - 6;
      const maxT = window.innerHeight - el.offsetHeight - 6;
      const newL = Math.max(6, Math.min(maxL, origLeft + dx));
      const newT = Math.max(6, Math.min(maxT, origTop + dy));
      el.style.left = `${newL}px`;
      el.style.top = `${newT}px`;
    });

    el.addEventListener("pointerup", (e) => {
      if (!dragging) return;
      dragging = false;
      try { el.releasePointerCapture(e.pointerId); } catch {}
      if (moved) {
        const rect = el.getBoundingClientRect();
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
      } else {
        openTrackerApp();
      }
    });

    document.body.appendChild(el);
  }

  const actor = getTargetActor();
  const state = getActorState(actor);
  const meta = STATUS_META[state.status] ?? STATUS_META.clean;
  el.className = `cst-widget ${meta.cls}${state.pendingCraving ? " has-alert" : ""}`;
  el.title = actor
    ? `${getStimName()} — ${actor.name}\nСтатус: ${meta.label}\nЗависимость: ${state.addiction}% | Насыщение: ${state.saturation}%`
    : `Трекер стимулятора (персонаж не выбран в настройках)`;

  const badge = el.querySelector(".cst-widget-badge");
  const showAlert = Boolean(state.pendingCraving || state.status === "withdrawal" || state.status === "overdose");
  if (badge) badge.style.display = showAlert ? "flex" : "none";
}

function openTrackerApp() {
  if (!canAccessTracker()) return;
  if (!trackerApp) trackerApp = new StimTrackerApp();
  trackerApp.render({ force: true });
}

// =============================================================================
// ГЛАВНОЕ ОКНО (ApplicationV2) + 3 ЧЕРЕДУЮЩИЕСЯ МИНИ-ИГРЫ
// =============================================================================

const { ApplicationV2 } = foundry.applications.api;

class StimTrackerApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "combat-stim-tracker-app",
    classes: ["combat-stim-tracker"],
    window: {
      title: "Био-трекер стимулятора",
      icon: "fa-solid fa-syringe",
      resizable: false
    },
    position: {
      width: 470,
      height: "auto"
    }
  };

  constructor(options = {}) {
    super(options);
    this._minigameActive = false;
    this._minigameCleanup = null;
    this._activeTab = "main"; // main | gm
  }

  async _prepareContext() {
    const actor = getTargetActor();
    const state = getActorState(actor);
    const stage = getStage(state.addiction);
    const meta = STATUS_META[state.status] ?? STATUS_META.clean;
    return {
      isGM: game.user.isGM,
      stimName: getStimName(),
      actor,
      state,
      stage,
      meta
    };
  }

  async _renderHTML(ctx) {
    const root = document.createElement("div");
    root.className = "cst-root";

    if (!ctx.actor) {
      root.innerHTML = `
        <div class="cst-empty">
          <i class="fa-solid fa-sliders"></i>
          <p>Персонаж ещё не привязан.</p>
          <p class="cst-muted">${ctx.isGM
            ? "Открой <strong>Настройки игры → Настройки модулей → Combat Stimulant & Addiction Tracker</strong> и выбери игрока и его персонажа."
            : "Попроси Мастера указать твоего персонажа в настройках модуля."}</p>
        </div>`;
      return root;
    }

    const { actor, state, stage, meta, stimName, isGM } = ctx;

    root.innerHTML = `
      <div class="cst-header">
        <img class="cst-avatar" src="${actor.img}" alt="${actor.name}">
        <div class="cst-title-block">
          <div class="cst-actor-name">${actor.name}</div>
          <div class="cst-stim-sub">Препарат: <span>${stimName}</span> • Запас: <strong>${state.doses}</strong> доз</div>
        </div>
        <div class="cst-status-pill ${meta.cls}">
          <i class="${meta.icon}"></i>
          <span>${meta.label}</span>
        </div>
      </div>

      ${state.pendingCraving ? `
        <div class="cst-craving-banner">
          <i class="fa-solid fa-bolt"></i>
          <div>
            <strong>Внезапный приступ тяги!</strong>
            <div>${state.pendingCraving.reason || "Руки дрожат, сознание требует дозу прямо сейчас."}</div>
          </div>
        </div>` : ""}

      ${isGM ? `
        <div class="cst-tabs">
          <button type="button" class="cst-tab ${this._activeTab === "main" ? "active" : ""}" data-tab="main">
            <i class="fa-solid fa-chart-line"></i> Трекер игрока
          </button>
          <button type="button" class="cst-tab ${this._activeTab === "gm" ? "active" : ""}" data-tab="gm">
            <i class="fa-solid fa-crown"></i> Панель Мастера
          </button>
        </div>` : ""}

      <div class="cst-panel ${this._activeTab === "main" ? "" : "hidden"}" data-panel="main">
        <div class="cst-bars">
          <div class="cst-bar-row">
            <div class="cst-bar-head">
              <span>Зависимость</span>
              <span style="color:${stage.color}; font-weight:700;">${state.addiction}% — ${stage.label}</span>
            </div>
            <div class="cst-track"><div class="cst-fill fill-addiction" style="width:${state.addiction}%; background:${stage.color};"></div></div>
          </div>

          <div class="cst-bar-row">
            <div class="cst-bar-head">
              <span>Насыщение (до ломки)</span>
              <span><strong>${state.saturation}%</strong> ${state.saturation <= 35 ? "⚠ Зона тяги" : ""}</span>
            </div>
            <div class="cst-track"><div class="cst-fill fill-saturation" style="width:${state.saturation}%;"></div></div>
          </div>

          <div class="cst-bar-row">
            <div class="cst-bar-head">
              <span>Риск передозировки</span>
              <span><strong>${state.overdoseRisk}%</strong></span>
            </div>
            <div class="cst-track"><div class="cst-fill fill-overdose" style="width:${state.overdoseRisk}%;"></div></div>
          </div>
        </div>

        <div class="cst-stats-strip">
          <div class="cst-stat-box">
            <span class="cst-stat-label">Ремиссия</span>
            <span class="cst-stat-val">${state.sobrietyDays} дн.</span>
          </div>
          <div class="cst-stat-box">
            <span class="cst-stat-label">Запас доз</span>
            <span class="cst-stat-val">${state.doses} шт.</span>
          </div>
          <div class="cst-stat-box">
            <span class="cst-stat-label">Сложность чека</span>
            <span class="cst-stat-val">×${stage.diff.toFixed(2)}</span>
          </div>
        </div>

        <div class="cst-actions">
          <button type="button" class="cst-btn btn-stim" data-action="take-dose" ${state.doses < 1 ? "disabled" : ""}>
            <i class="fa-solid fa-syringe"></i> Вколоть дозу (1)
          </button>
          <button type="button" class="cst-btn btn-double" data-action="double-dose" ${state.doses < 2 ? "disabled" : ""}>
            <i class="fa-solid fa-biohazard"></i> Форсаж (2 дозы)
          </button>
          <button type="button" class="cst-btn btn-resist" data-action="start-minigame">
            <i class="fa-solid fa-brain"></i> Сдержаться (Скилчек)
          </button>
          ${state.status === "stimmed" ? `
            <button type="button" class="cst-btn btn-crash" data-action="end-stim">
              <i class="fa-solid fa-arrow-trend-down"></i> Завершить действие
            </button>` : ""}
        </div>

        <!-- Контейнер мини-игр -->
        <div class="cst-minigame-box hidden" data-role="minigame-box"></div>

        ${state.history?.length ? `
          <div class="cst-log">
            <div class="cst-log-title">Журнал состояний</div>
            <ul>${state.history.slice(0, 5).map((h) => `<li>${h}</li>`).join("")}</ul>
          </div>` : ""}
      </div>

      ${isGM ? `
        <div class="cst-panel ${this._activeTab === "gm" ? "" : "hidden"}" data-panel="gm">
          <div class="cst-gm-grid">
            <label>Зависимость (0–100)
              <input type="number" min="0" max="100" name="addiction" value="${state.addiction}">
            </label>
            <label>Насыщение (0–100)
              <input type="number" min="0" max="100" name="saturation" value="${state.saturation}">
            </label>
            <label>Риск передоза (0–100)
              <input type="number" min="0" max="100" name="overdoseRisk" value="${state.overdoseRisk}">
            </label>
            <label>Запас доз
              <input type="number" min="0" max="99" name="doses" value="${state.doses}">
            </label>
            <label>Дней трезвости
              <input type="number" min="0" max="999" name="sobrietyDays" value="${state.sobrietyDays}">
            </label>
            <label>Текущий статус
              <select name="status">
                ${Object.entries(STATUS_META).map(([k, v]) =>
                  `<option value="${k}" ${state.status === k ? "selected" : ""}>${v.label}</option>`
                ).join("")}
              </select>
            </label>
          </div>
          <button type="button" class="cst-btn btn-save-gm" data-action="gm-save">
            <i class="fa-solid fa-floppy-disk"></i> Применить значения и эффекты
          </button>

          <hr class="cst-sep">
          <div class="cst-gm-trigger">
            <input type="text" name="cravingReason" placeholder="Причина приступа (напр.: запах крови, стресс в бою)...">
            <button type="button" class="cst-btn btn-danger" data-action="gm-craving">
              <i class="fa-solid fa-bolt"></i> Вызвать внезапный приступ тяги!
            </button>
          </div>

          <div class="cst-gm-quick">
            <button type="button" class="cst-btn btn-subtle" data-action="gm-add-dose">+1 доза</button>
            <button type="button" class="cst-btn btn-subtle" data-action="gm-long-rest">Тик Долгого отдыха</button>
            <button type="button" class="cst-btn btn-subtle" data-action="gm-clear-effects">Снять эффекты</button>
            <button type="button" class="cst-btn btn-subtle" data-action="gm-reset">Сбросить всё</button>
          </div>
        </div>` : ""}
    `;

    return root;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onRender() {
    const el = this.element;
    const actor = getTargetActor();
    if (!actor) return;

    // Вкладки (для ГМ)
    el.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._stopMinigame();
        this._activeTab = btn.dataset.tab;
        this.render({ force: false });
      });
    });

    // Действия игрока
    el.querySelector("[data-action='take-dose']")?.addEventListener("click", async () => {
      this._stopMinigame();
      await takeDose(actor, { doubleDose: false });
    });

    el.querySelector("[data-action='double-dose']")?.addEventListener("click", async () => {
      this._stopMinigame();
      await takeDose(actor, { doubleDose: true });
    });

    el.querySelector("[data-action='end-stim']")?.addEventListener("click", async () => {
      this._stopMinigame();
      await endStimCrash(actor);
    });

    el.querySelector("[data-action='start-minigame']")?.addEventListener("click", () => {
      this._launchNextMinigame(actor);
    });

    // Действия Мастера
    el.querySelector("[data-action='gm-save']")?.addEventListener("click", async () => {
      const panel = el.querySelector("[data-panel='gm']");
      const patch = {
        addiction: Number(panel.querySelector("[name='addiction']").value),
        saturation: Number(panel.querySelector("[name='saturation']").value),
        overdoseRisk: Number(panel.querySelector("[name='overdoseRisk']").value),
        doses: Number(panel.querySelector("[name='doses']").value),
        sobrietyDays: Number(panel.querySelector("[name='sobrietyDays']").value),
        status: panel.querySelector("[name='status']").value,
        pendingCraving: null
      };
      const next = await saveActorState(actor, patch, "Мастер обновил показатели");
      await syncDndEffects(actor, next);
      ui.notifications.info("Показатели стимулятора обновлены.");
    });

    el.querySelector("[data-action='gm-craving']")?.addEventListener("click", async () => {
      const reason = el.querySelector("[name='cravingReason']")?.value?.trim()
        || "Нервная система требует новую дозу прямо сейчас!";
      const state = getActorState(actor);
      const nextStatus = state.status === "withdrawal" ? "withdrawal" : "craving";
      await saveActorState(actor, {
        status: nextStatus,
        pendingCraving: { id: foundry.utils.randomID(), reason, ts: Date.now() }
      }, `Приступ тяги: ${reason}`);
      await sendSecretChat(
        `ВНЕЗАПНЫЙ ПРИСТУП ТЯГИ — ${actor.name}`,
        `${reason}<br>Открой трекер и нажми <strong>«Сдержаться (Скилчек)»</strong> или прими дозу.`,
        "warn"
      );
      ui.notifications.info("Сигнал приступа отправлен игроку.");
    });

    el.querySelector("[data-action='gm-add-dose']")?.addEventListener("click", async () => {
      const st = getActorState(actor);
      await saveActorState(actor, { doses: st.doses + 1 }, "Получена +1 доза");
    });

    el.querySelector("[data-action='gm-long-rest']")?.addEventListener("click", async () => {
      await saveActorState(actor, { lastRestTs: 0 });
      await processRest(actor, true);
    });

    el.querySelector("[data-action='gm-clear-effects']")?.addEventListener("click", async () => {
      await clearStimEffects(actor);
      await saveActorState(actor, { status: "clean", pendingCraving: null }, "Эффекты сняты Мастером");
    });

    el.querySelector("[data-action='gm-reset']")?.addEventListener("click", async () => {
      await clearStimEffects(actor);
      await actor.setFlag(MODULE_ID, "state", foundry.utils.deepClone(DEFAULT_STATE));
      ui.notifications.info("Трекер сброшен к начальным значениям.");
    });
  }

  _onClose() {
    this._stopMinigame();
  }

  _stopMinigame() {
    this._minigameActive = false;
    if (typeof this._minigameCleanup === "function") {
      this._minigameCleanup();
      this._minigameCleanup = null;
    }
  }

  // ---------------------------------------------------------------------------
  // РОТАЦИЯ И ЗАПУСК 3 МИНИ-ИГР
  // ---------------------------------------------------------------------------
  async _launchNextMinigame(actor) {
    this._stopMinigame();
    const box = this.element?.querySelector("[data-role='minigame-box']");
    if (!box) return;

    const state = getActorState(actor);
    const stage = getStage(state.addiction);
    // Чередуем 0 -> 1 -> 2 -> 0 (или случайная из двух недавних несыгранных)
    const nextIdx = (state.lastMinigame + 1) % 3;
    this._minigameActive = true;
    box.classList.remove("hidden");

    const onFinish = async ({ success, perfect, gameTitle, details }) => {
      this._stopMinigame();
      const cur = getActorState(actor);
      let nextState;

      if (success) {
        const reduceAdd = perfect ? 4 : 2;
        nextState = await saveActorState(actor, {
          status: cur.status === "stimmed" ? "stimmed" : "suppressed",
          addiction: cur.addiction - reduceAdd,
          sobrietyDays: cur.sobrietyDays + 1,
          lastMinigame: nextIdx,
          pendingCraving: null
        }, `${gameTitle}: ${perfect ? "Идеальный успех!" : "Успех"} (зависимость -${reduceAdd}%)`);

        await syncDndEffects(actor, nextState);
        await sendSecretChat(
          `${actor.name} сдержал тягу (${gameTitle})`,
          `${perfect ? "<strong>Идеальный контроль!</strong> " : ""}Сознание очистилось, тремор отступил.<br>
           • Ломка подавлена, состояние <em>Отравлен</em> снято.<br>
           • Зависимость: <strong>${nextState.addiction}%</strong> (-${reduceAdd}%) | Ремиссия: <strong>${nextState.sobrietyDays}</strong>.<br>
           <span style="opacity:.75;">${details}</span>`,
          "success"
        );
      } else {
        nextState = await saveActorState(actor, {
          status: "withdrawal",
          addiction: cur.addiction + 2,
          lastMinigame: nextIdx,
          pendingCraving: null
        }, `${gameTitle}: Провал → Ломка (Отравлен)`);

        await syncDndEffects(actor, nextState);
        await sendSecretChat(
          `${actor.name} не справился с тягой (${gameTitle})`,
          `Мысли спутались, тело сводит ознобом.<br>
           • Наложена <strong>Ломка (Отравлен)</strong>.<br>
           • Зависимость: <strong>${nextState.addiction}%</strong> (+2%).<br>
           <span style="opacity:.75;">${details}</span>`,
          "danger"
        );
      }

      this.render({ force: false });
    };

    if (nextIdx === 0) {
      this._runRadialSkillCheck(box, stage.diff, onFinish);
    } else if (nextIdx === 1) {
      this._runTremorBalance(box, stage.diff, onFinish);
    } else {
      this._runImpulseGrid(box, stage.diff, onFinish);
    }
  }

  // ---------------------------------------------------------------------------
  // МИНИ-ИГРА 1: «ХОЛОДНЫЙ ПУЛЬС» (РАДИАЛЬНЫЙ СКИЛЧЕК)
  // ---------------------------------------------------------------------------
  _runRadialSkillCheck(box, diff, onFinish) {
    const title = "Холодный пульс";
    const targetHits = 3;
    const maxMisses = 2;
    let hits = 0, misses = 0, perfectHits = 0;

    box.innerHTML = `
      <div class="cst-mg-head">
        <span><i class="fa-solid fa-bullseye"></i> ${title}</span>
        <span class="cst-mg-score">Попадания: <b>0/${targetHits}</b> • Ошибки: <b>0/${maxMisses}</b></span>
      </div>
      <div class="cst-mg-hint">Нажми <b>Пробел</b> или кнопку, когда луч пройдёт через бирюзовую дугу!</div>
      <div class="cst-canvas-wrap">
        <canvas width="220" height="220"></canvas>
      </div>
      <button type="button" class="cst-btn btn-mg-hit">ЗАФИКСИРОВАТЬ (ПРОБЕЛ)</button>
    `;

    const canvas = box.querySelector("canvas");
    const ctx = canvas.getContext("2d");
    const scoreEl = box.querySelector(".cst-mg-score");
    const hitBtn = box.querySelector(".btn-mg-hit");

    let angle = 0;
    let dir = 1;
    let speed = 2.2 * diff; // рад/сек
    const arcSize = Math.max(0.32, 0.68 / Math.sqrt(diff));
    let targetStart = Math.PI * 0.7;
    let lastTs = performance.now();
    let rafId = null;
    let flashColor = null;
    let flashTimer = 0;

    const placeZone = () => {
      // Ставим новую дугу минимум в 1.1 радиана впереди текущей стрелки
      targetStart = (angle + dir * (1.2 + Math.random() * 2.5) + Math.PI * 4) % (Math.PI * 2);
    };
    placeZone();

    const normalizeAngle = (a) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);

    const checkHit = () => {
      if (!this._minigameActive) return;
      const cur = normalizeAngle(angle);
      const start = normalizeAngle(targetStart);
      const rel = normalizeAngle(cur - start);

      if (rel <= arcSize) {
        hits += 1;
        const centerDist = Math.abs(rel - arcSize / 2);
        if (centerDist <= arcSize * 0.22) perfectHits += 1;
        flashColor = "#2ecc71";
        flashTimer = 0.22;
        dir *= -1;
        speed += 0.35 * diff;
        placeZone();
      } else {
        misses += 1;
        flashColor = "#e74c3c";
        flashTimer = 0.25;
      }

      scoreEl.innerHTML = `Попадания: <b>${hits}/${targetHits}</b> • Ошибки: <b>${misses}/${maxMisses}</b>`;
      if (hits >= targetHits) {
        onFinish({
          success: true,
          perfect: misses === 0 && perfectHits >= 1,
          gameTitle: title,
          details: `Точных фиксаций: ${hits}/${targetHits}, в центр: ${perfectHits}, промахов: ${misses}.`
        });
      } else if (misses >= maxMisses) {
        onFinish({
          success: false,
          perfect: false,
          gameTitle: title,
          details: `Срыв пульса: ${hits}/${targetHits} попаданий, ${misses} промаха.`
        });
      }
    };

    const onKey = (e) => {
      if (e.code === "Space" && !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
        e.preventDefault();
        e.stopPropagation();
        checkHit();
      }
    };

    hitBtn.addEventListener("click", checkHit);
    window.addEventListener("keydown", onKey, true);

    const loop = (now) => {
      if (!this._minigameActive) return;
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;
      angle = normalizeAngle(angle + dir * speed * dt);
      if (flashTimer > 0) flashTimer -= dt;

      const cx = 110, cy = 110, r = 82;
      ctx.clearRect(0, 0, 220, 220);

      // Фон кольца
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.lineWidth = 14;
      ctx.stroke();

      // Целевая зона
      ctx.beginPath();
      ctx.arc(cx, cy, r, targetStart, targetStart + arcSize);
      ctx.strokeStyle = "#00e5ff";
      ctx.lineWidth = 16;
      ctx.stroke();

      // Идеальный центр зоны
      const mid = targetStart + arcSize / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, mid - arcSize * 0.15, mid + arcSize * 0.15);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 16;
      ctx.stroke();

      // Стрелка
      const nx = cx + Math.cos(angle) * (r + 12);
      const ny = cy + Math.sin(angle) * (r + 12);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(nx, ny);
      ctx.strokeStyle = flashTimer > 0 ? flashColor : "#ff5252";
      ctx.lineWidth = 3.5;
      ctx.stroke();

      // Центр
      ctx.beginPath();
      ctx.arc(cx, cy, 18, 0, Math.PI * 2);
      ctx.fillStyle = flashTimer > 0 ? flashColor : "#121a26";
      ctx.fill();
      ctx.strokeStyle = "#00e5ff";
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = "#e6edf3";
      ctx.font = "bold 14px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${hits}/${targetHits}`, cx, cy);

      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);
    this._minigameCleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKey, true);
    };
  }

  // ---------------------------------------------------------------------------
  // МИНИ-ИГРА 2: «СБИТЬ ТРЕМОР» (БАЛАНС С ДРОЖАНИЕМ)
  // ---------------------------------------------------------------------------
  _runTremorBalance(box, diff, onFinish) {
    const title = "Сбить тремор";
    const targetLocks = 3;
    const maxMisses = 2;
    let locks = 0, misses = 0;

    box.innerHTML = `
      <div class="cst-mg-head">
        <span><i class="fa-solid fa-wave-square"></i> ${title}</span>
        <span class="cst-mg-score">Стабилизаций: <b>0/${targetLocks}</b> • Ошибки: <b>0/${maxMisses}</b></span>
      </div>
      <div class="cst-mg-hint">Поймай дрожащий маркер внутри плавающей зелёной зоны (<b>Пробел</b> или кнопка).</div>
      <div class="cst-canvas-wrap">
        <canvas width="390" height="78"></canvas>
      </div>
      <button type="button" class="cst-btn btn-mg-hit">УДЕРЖАТЬ (ПРОБЕЛ)</button>
    `;

    const canvas = box.querySelector("canvas");
    const ctx = canvas.getContext("2d");
    const scoreEl = box.querySelector(".cst-mg-score");
    const hitBtn = box.querySelector(".btn-mg-hit");

    const W = 390, H = 78;
    let cursorX = W / 2;
    let cursorVel = 185 * diff;
    let zoneWidth = Math.max(54, 96 / Math.sqrt(diff));
    let zoneX = 110 + Math.random() * 140;
    let zoneVel = 52 * diff;
    let lastTs = performance.now();
    let rafId = null;
    let shakeAmt = 0;

    const checkLock = () => {
      if (!this._minigameActive) return;
      if (cursorX >= zoneX && cursorX <= zoneX + zoneWidth) {
        locks += 1;
        zoneWidth = Math.max(42, zoneWidth - 9);
        zoneX = 20 + Math.random() * (W - zoneWidth - 40);
        cursorVel = (Math.abs(cursorVel) + 35) * (Math.random() > 0.5 ? 1 : -1);
      } else {
        misses += 1;
        shakeAmt = 6;
      }

      scoreEl.innerHTML = `Стабилизаций: <b>${locks}/${targetLocks}</b> • Ошибки: <b>${misses}/${maxMisses}</b>`;
      if (locks >= targetLocks) {
        onFinish({
          success: true,
          perfect: misses === 0,
          gameTitle: title,
          details: `Тремор подавлен: ${locks}/${targetLocks} фиксаций, промахов: ${misses}.`
        });
      } else if (misses >= maxMisses) {
        onFinish({
          success: false,
          perfect: false,
          gameTitle: title,
          details: `Руки не слушаются: ${locks}/${targetLocks} фиксаций, ${misses} промаха.`
        });
      }
    };

    const onKey = (e) => {
      if (e.code === "Space" && !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
        e.preventDefault();
        e.stopPropagation();
        checkLock();
      }
    };

    hitBtn.addEventListener("click", checkLock);
    window.addEventListener("keydown", onKey, true);

    const loop = (now) => {
      if (!this._minigameActive) return;
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;

      // Движение зоны
      zoneX += zoneVel * dt;
      if (zoneX <= 12) { zoneX = 12; zoneVel = Math.abs(zoneVel); }
      if (zoneX + zoneWidth >= W - 12) { zoneX = W - 12 - zoneWidth; zoneVel = -Math.abs(zoneVel); }

      // Движение курсора + случайный тремор
      const jitter = (Math.random() - 0.5) * 90 * diff;
      cursorX += (cursorVel + jitter) * dt;
      if (cursorX <= 12) { cursorX = 12; cursorVel = Math.abs(cursorVel); }
      if (cursorX >= W - 12) { cursorX = W - 12; cursorVel = -Math.abs(cursorVel); }
      if (shakeAmt > 0) shakeAmt = Math.max(0, shakeAmt - dt * 20);

      ctx.clearRect(0, 0, W, H);
      ctx.save();
      if (shakeAmt > 0) ctx.translate((Math.random() - 0.5) * shakeAmt, (Math.random() - 0.5) * shakeAmt);

      // Полоса
      ctx.fillStyle = "rgba(255,255,255,0.08)";
      ctx.fillRect(10, 22, W - 20, 34);
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.strokeRect(10, 22, W - 20, 34);

      // Целевая зона
      const inside = cursorX >= zoneX && cursorX <= zoneX + zoneWidth;
      ctx.fillStyle = inside ? "rgba(46, 204, 113, 0.55)" : "rgba(0, 229, 255, 0.30)";
      ctx.fillRect(zoneX, 22, zoneWidth, 34);
      ctx.strokeStyle = inside ? "#2ecc71" : "#00e5ff";
      ctx.lineWidth = 2;
      ctx.strokeRect(zoneX, 22, zoneWidth, 34);

      // Курсор
      ctx.fillStyle = inside ? "#ffffff" : "#ff5252";
      ctx.fillRect(cursorX - 3, 12, 6, 54);
      ctx.restore();

      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);
    this._minigameCleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKey, true);
    };
  }

  // ---------------------------------------------------------------------------
  // МИНИ-ИГРА 3: «ПОДАВИТЬ ИМПУЛЬС» (РЕФЛЕКС-СЕТКА 3×3)
  // ---------------------------------------------------------------------------
  _runImpulseGrid(box, diff, onFinish) {
    const title = "Подавить импульс";
    const goal = Math.min(8, Math.round(5 + diff));
    const totalTime = Math.max(7.5, 11.5 - diff * 1.6);
    const maxMistakes = 2;

    let cleared = 0, mistakes = 0;
    let timeLeft = totalTime;
    let targetCell = -1;
    let decoyCells = new Set();

    box.innerHTML = `
      <div class="cst-mg-head">
        <span><i class="fa-solid fa-table-cells"></i> ${title}</span>
        <span class="cst-mg-score">Узлы: <b>0/${goal}</b> • Ошибки: <b>0/${maxMistakes}</b></span>
      </div>
      <div class="cst-mg-hint">Жми на <b>бирюзовые</b> узлы контроля. Не трогай <b>красные</b> вспышки тяги!</div>
      <div class="cst-timer-bar"><div class="cst-timer-fill" style="width:100%;"></div></div>
      <div class="cst-grid">
        ${Array.from({ length: 9 }, (_, i) => `<button type="button" class="cst-cell" data-idx="${i}"></button>`).join("")}
      </div>
    `;

    const scoreEl = box.querySelector(".cst-mg-score");
    const timerFill = box.querySelector(".cst-timer-fill");
    const cells = Array.from(box.querySelectorAll(".cst-cell"));

    const spawnRound = () => {
      cells.forEach((c) => c.classList.remove("is-target", "is-decoy"));
      const pool = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => i !== targetCell);
      targetCell = pool[Math.floor(Math.random() * pool.length)];
      decoyCells = new Set();

      const decoyCount = diff >= 1.25 ? 2 : 1;
      const rest = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => i !== targetCell);
      for (let d = 0; d < decoyCount; d++) {
        const pick = rest.splice(Math.floor(Math.random() * rest.length), 1)[0];
        decoyCells.add(pick);
      }

      cells[targetCell].classList.add("is-target");
      decoyCells.forEach((idx) => cells[idx].classList.add("is-decoy"));
    };

    spawnRound();

    cells.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!this._minigameActive) return;
        const idx = Number(btn.dataset.idx);
        if (idx === targetCell) {
          cleared += 1;
          scoreEl.innerHTML = `Узлы: <b>${cleared}/${goal}</b> • Ошибки: <b>${mistakes}/${maxMistakes}</b>`;
          if (cleared >= goal) {
            onFinish({
              success: true,
              perfect: mistakes === 0,
              gameTitle: title,
              details: `Нейроимпульсы подавлены (${cleared}/${goal}), ошибок: ${mistakes}, запас времени: ${timeLeft.toFixed(1)}с.`
            });
            return;
          }
          spawnRound();
        } else if (decoyCells.has(idx)) {
          mistakes += 1;
          timeLeft = Math.max(0, timeLeft - 1.2);
          scoreEl.innerHTML = `Узлы: <b>${cleared}/${goal}</b> • Ошибки: <b>${mistakes}/${maxMistakes}</b>`;
          if (mistakes >= maxMistakes) {
            onFinish({
              success: false,
              perfect: false,
              gameTitle: title,
              details: `Перехват тягой: ${cleared}/${goal} узлов, ${mistakes} срыва на красных импульсах.`
            });
            return;
          }
          spawnRound();
        }
      });
    });

    let lastTs = performance.now();
    let rafId = null;
    const tick = (now) => {
      if (!this._minigameActive) return;
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;
      timeLeft -= dt;
      timerFill.style.width = `${Math.max(0, (timeLeft / totalTime) * 100)}%`;

      if (timeLeft <= 0) {
        onFinish({
          success: false,
          perfect: false,
          gameTitle: title,
          details: `Время вышло: подавлено ${cleared}/${goal} узлов.`
        });
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    this._minigameCleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }
}

// =============================================================================
// РЕГИСТРАЦИЯ НАСТРОЕК И ХУКОВ
// =============================================================================

Hooks.once("ready", () => {
  const userChoices = { "": "— Не выбран —" };
  for (const u of game.users) {
    if (!u.isGM) userChoices[u.id] = u.name;
  }

  const actorChoices = { "": "— Не выбран —" };
  for (const a of game.actors) {
    if (a.type === "character") actorChoices[a.id] = a.name;
  }

  game.settings.register(MODULE_ID, "targetUserId", {
    name: "Целевой игрок (доступ к трекеру)",
    hint: "Только этот игрок и Мастер видят иконку и окно стимулятора.",
    scope: "world",
    config: true,
    type: String,
    choices: userChoices,
    default: "",
    onChange: () => updateFloatingWidget()
  });

  game.settings.register(MODULE_ID, "targetActorId", {
    name: "Персонаж с зависимостью",
    hint: "На этого персонажа сохраняется прогресс и вешаются эффекты стимулятора/ломки.",
    scope: "world",
    config: true,
    type: String,
    choices: actorChoices,
    default: "",
    onChange: () => {
      updateFloatingWidget();
      if (trackerApp?.rendered) trackerApp.render({ force: false });
    }
  });

  game.settings.register(MODULE_ID, "stimName", {
    name: "Название боевого стимулятора",
    hint: "Отображается в интерфейсе, эффектах и шёпотах в чате.",
    scope: "world",
    config: true,
    type: String,
    default: "«Хлад-9»",
    onChange: () => {
      updateFloatingWidget();
      if (trackerApp?.rendered) trackerApp.render({ force: false });
    }
  });

  game.settings.register(MODULE_ID, "autoApplyEffects", {
    name: "Автоматически вешать Active Effects (dnd5e)",
    hint: "Вешает баффы стимулятора, статус «Отравлен» при ломке и «Истощение» при передозе.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "triggerRestHook", {
    name: "Автообновление при Коротком и Долгом отдыхе",
    hint: "При Долгом отдыхе падает насыщение и может начаться тяга или ломка.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  // Запоминаем текущий ID приступа, чтобы не триггерить уведомление при F5
  const targetActor = getTargetActor();
  if (targetActor) {
    lastSeenCravingId = getActorState(targetActor).pendingCraving?.id ?? null;
  }

  updateFloatingWidget();
});

// Реакция на изменения актёра в реальном времени (синхронизация между ГМ и игроком)
Hooks.on("updateActor", (actor) => {
  if (!canAccessTracker()) return;
  const target = getTargetActor();
  if (!target || actor.id !== target.id) return;

  updateFloatingWidget();

  const state = getActorState(actor);
  const cravingId = state.pendingCraving?.id ?? null;
  if (cravingId && cravingId !== lastSeenCravingId) {
    lastSeenCravingId = cravingId;
    if (!game.user.isGM) {
      ui.notifications.warn(`Вспышка тяги к ${getStimName()}! Открой трекер.`);
      openTrackerApp();
    }
  }

  if (trackerApp?.rendered && !trackerApp._minigameActive) {
    trackerApp.render({ force: false });
  }
});

// Реакция на Короткий / Долгий отдых в dnd5e 6.x
Hooks.on("dnd5e.restCompleted", async (actor, result, config) => {
  if (!game.settings.get(MODULE_ID, "triggerRestHook")) return;
  const target = getTargetActor();
  if (!target || actor?.id !== target.id) return;
  if (!actor.isOwner && !game.user.isGM) return;

  const isLongRest = Boolean(result?.longRest ?? (config?.type === "long"));
  await processRest(actor, isLongRest);
});