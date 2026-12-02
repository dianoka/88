let csrfToken = "";
let currentUser = null;
const emptyDashboard = () => ({ devices: [], scenarios: [], notifications: [], activity: [] });
let dashboard = emptyDashboard();
let dashboardUpdatedAt = null;
let dashboardLoadPromise = null;
let dashboardRefreshTimer = null;
let dashboardRefreshInFlight = false;
let dashboardRefreshPending = false;
let authMode = "login";
let activeCategory = "all";
let selectedDeviceId = null;
let lightBrightness = 75;
let selectedLightMode = "warm";
let selectedScenarioId = null;
let scenarioEditorId = null;
let editorConditions = [];
let editorActions = [];
let confirmDialogResolver = null;
let dashboardEvents = null;
const inviteTokenFromUrl = new URLSearchParams(window.location.search).get("invite");
if(inviteTokenFromUrl) {
  sessionStorage.setItem("pendingHomeInvite",inviteTokenFromUrl);
  history.replaceState(null,"",window.location.pathname);
}
const runningExecutions = new Set();
const executionProgress = new Map();
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const roleNames = { admin: "Администратор", user: "Пользователь", observer: "Наблюдатель" };
const scenarioPresentations = {
  "Доброе утро": { image: "scenario-morning.png" },
  "Ночь": { image: "scenario-night.png" },
  "Я ухожу": { image: "scenario-away.png" }
};
const scenarioIconImages = {
  sunrise:"scenario-sunrise.jpg",moon:"scenario-moon.jpg",home:"scenario-home.jpg",
  star:"scenario-star.jpg",shield:"scenario-protection.jpg"
};

window.setTimeout(()=>{
  const fonts=document.createElement("link");
  fonts.rel="stylesheet";
  fonts.href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@400;500;600&family=Manrope:wght@400;500;600;700&display=swap";
  document.head.append(fonts);
},1000);

async function api(url, options = {}) {
  const headers = { "Content-Type":"application/json", ...(options.headers || {}) };
  if (options.method && options.method !== "GET") headers["x-csrf-token"] = csrfToken;
  const response = await fetch(url, { credentials:"same-origin", cache:"no-store", ...options, headers });
  const contentType=response.headers.get("content-type")||"";
  if(!contentType.includes("application/json")) {
    const error=new Error("Сервер вернул HTML вместо ответа API. Перезапустите актуальную версию приложения.");
    error.status=response.status;
    throw error;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error=new Error(data.error||"Произошла ошибка.");
    error.status=response.status;
    error.data=data;
    throw error;
  }
  return data;
}
async function refreshToken() { const d = await api("/api/csrf"); csrfToken = d.token; }
function toast(message) { const el=$("#toast"); el.textContent=message; el.classList.add("show"); setTimeout(()=>el.classList.remove("show"),2600); }
function confirmModal({title,message,confirmLabel="Удалить"}) {
  $("#confirmDialogTitle").textContent=title;
  $("#confirmDialogMessage").textContent=message;
  $("#confirmDialogConfirm").textContent=confirmLabel;
  $("#confirmDialog").showModal();
  return new Promise(resolve=>{confirmDialogResolver=resolve;});
}
function finishConfirmModal(confirmed) {
  const resolve=confirmDialogResolver;
  confirmDialogResolver=null;
  if($("#confirmDialog").open) $("#confirmDialog").close();
  if(resolve) resolve(confirmed);
}
function setAuthMode(mode) {
  authMode=mode;
  $$(".tab").forEach(b=>b.classList.toggle("active",b.dataset.auth===mode));
  $("#nameWrap").classList.toggle("hidden",mode!=="register");
  $("#authTitle").textContent=mode==="login"?"С возвращением":"Создать аккаунт";
  $("#authSubtitle").textContent=mode==="login"?"Войди, чтобы продолжить управление домом.":"Зарегистрируйся, чтобы подключить свой дом.";
  $("#authSubmit").innerHTML=mode==="login"?'Войти <span>→</span>':'Зарегистрироваться <span>→</span>';
  $("#authMessage").textContent="";
  $("#authForm").elements.password.autocomplete=mode==="login"?"current-password":"new-password";
  updateAuthHint();
}
function updateAuthHint() {
  $("#authHint").textContent=sessionStorage.getItem("pendingHomeInvite")
    ?"Ссылка приглашает вас в семью. Войдите или зарегистрируйтесь под личным аккаунтом приглашённого; перед вступлением сайт покажет, для какого аккаунта принимается приглашение."
    :"Для каждого аккаунта создаётся отдельный пустой умный дом, где вы будете администратором.";
}
$$(".tab").forEach(b=>b.addEventListener("click",()=>setAuthMode(b.dataset.auth)));
updateAuthHint();
$("#authForm").addEventListener("submit",async e=>{
  e.preventDefault(); const f=new FormData(e.currentTarget);
  const body={email:f.get("email"),password:f.get("password")};
  if(authMode==="register") body.name=f.get("name");
  try {
    const data=await api(`/api/${authMode}`,{method:"POST",body:JSON.stringify(body)});
    csrfToken=data.token;
    await enterApp(data.user);
  } catch(err) {
    if($("#authView").classList.contains("hidden")) toast(err.message);
    else $("#authMessage").textContent=err.message;
  }
});
function showApp() {
  $("#authView").classList.add("hidden"); $("#appView").classList.remove("hidden");
  $(".main-content").classList.add("home-active");
  $("#profileName").textContent=currentUser.name; $("#profileRole").textContent=roleNames[currentUser.role];
  $("#avatar").textContent=currentUser.name.trim().charAt(0).toUpperCase();
  $("#settingsEmail").textContent=currentUser.email; $("#settingsRole").textContent=roleNames[currentUser.role];
  $$(".admin-only").forEach(el=>el.classList.toggle("hidden",currentUser.role!=="admin"));
  $("#homeInviteFamily").classList.toggle("hidden",currentUser.role!=="admin");
  $("#communityDescription").textContent=currentUser.role==="admin"
    ?"Привяжите VK в настройках, чтобы управлять домом с телефона и получать уведомления. Затем приглашайте близких в раздел «Участники дома»."
    :"Привяжите VK в настройках, чтобы управлять домом с телефона и получать уведомления. Для приглашения близких обратитесь к администратору.";
  loadVkStatus();
  connectDashboardEvents();
}
async function enterApp(user) {
  currentUser=user;
  dashboard=emptyDashboard();
  dashboardUpdatedAt=null;
  try {
    await acceptPendingHomeInvite();
    await loadHomes();
    await loadDashboard();
    showApp();
  } catch(error) {
    currentUser=null;
    dashboard=emptyDashboard();
    dashboardUpdatedAt=null;
    throw error;
  }
}
async function acceptPendingHomeInvite() {
  const token=sessionStorage.getItem("pendingHomeInvite");
  if(!token) return false;
  let invitation;
  try {
    invitation=await api(`/api/home-invitations/${encodeURIComponent(token)}`);
  } catch(error) {
    toast(error.message);
    if(error.status===404||error.status===400) {
      sessionStorage.removeItem("pendingHomeInvite");
      updateAuthHint();
    }
    return false;
  }
  const confirmed=await confirmModal({
    title:"Принять приглашение в дом?",
    message:`Вас приглашают в дом «${invitation.homeName}». Сейчас выбран аккаунт «${currentUser.name}» (${currentUser.email}). Если это не аккаунт приглашённого, нажмите «Отмена», выйдите и войдите или зарегистрируйтесь под его личным аккаунтом.`,
    confirmLabel:"Принять приглашение"
  });
  if(!confirmed) {
    toast("Приглашение сохранено. Вы можете выйти и войти под аккаунтом приглашённого.");
    return false;
  }
  try {
    const result=await api("/api/home-invitations/accept",{
      method:"POST",body:JSON.stringify({token})
    });
    currentUser=result.user;
    sessionStorage.removeItem("pendingHomeInvite");
    updateAuthHint();
    toast(`Вы добавлены в дом «${result.homeName}».`);
    return true;
  } catch(error) {
    toast(error.message);
    return false;
  }
}
function showAuth() {
  if(dashboardEvents) dashboardEvents.close();
  dashboardEvents=null;
  $("#appView").classList.add("hidden"); $("#authView").classList.remove("hidden");
  updateAuthHint();
}
const pageInfo={home:["Доброе утро!","Ваш дом под контролем."],devices:["Устройства","Управляйте подключёнными устройствами."],scenarios:["Сценарии","Автоматизируйте повседневные действия."],notifications:["Уведомления","Всё, что происходит в вашем доме."],users:["Участники дома","Управление доступом к выбранному дому."],settings:["Настройки","Персонализация и параметры."]};
function navigate(page) {
  if(page==="users"&&currentUser.role!=="admin") return;
  $(".main-content").classList.toggle("home-active",page==="home");
  $(".main-content").classList.toggle("devices-active",page==="devices");
  $(".main-content").classList.toggle("scenarios-active",page==="scenarios");
  $("#appView").classList.toggle("devices-page-active",page==="devices");
  $("#appView").classList.toggle("scenarios-page-active",page==="scenarios");
  $$(".page").forEach(p=>p.classList.add("hidden"));
  $(`#${page}Page`).classList.remove("hidden");
  $$(".nav-item").forEach(b=>b.classList.toggle("active",b.dataset.page===page));
  $("#pageTitle").textContent=pageInfo[page][0]; $("#pageSubtitle").textContent=pageInfo[page][1];
  if(page==="home") updateHomeGreeting();
  if(page==="users") loadUsers();
}
$$("[data-page]").forEach(b=>b.addEventListener("click",()=>navigate(b.dataset.page)));
function updateHomeGreeting() {
  const hour=new Date().getHours();
  const greeting=hour<12?"Доброе утро!":hour<18?"Добрый день!":"Добрый вечер!";
  $("#homeGreeting").textContent=greeting;
  if($(".main-content").classList.contains("home-active")) $("#pageTitle").textContent=greeting;
  const updated=dashboardUpdatedAt
    ?dashboardUpdatedAt.toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"})
    :"загружаем данные";
  $("#dashboardUpdatedAt").textContent=`Состояние дома обновлено · ${updated}`;
}
function deviceCard(d) {
  const canControl=currentUser.role!=="observer";
  return `<article class="device-card"><div class="device-art device-art-${escapeHtml(d.type)}">${deviceArtwork(d.type)}</div><h3>${escapeHtml(d.name)}</h3><p>${escapeHtml(d.room)} · ${escapeHtml(deviceStatusLabel(d))}</p><div class="device-footer"><small>${escapeHtml(d.value||"Устройство")}</small><button class="toggle ${d.status?"on":""}" data-toggle="${d.id}" aria-label="Переключить ${escapeHtml(d.name)}" ${canControl?"":"disabled"}></button></div></article>`;
}
function catalogDeviceCard(d) {
  const canControl=currentUser.role!=="observer";
  const selected=d.id===selectedDeviceId;
  const lightModeClass=d.type==="light"?` light-mode-${selectedLightMode}`:"";
  return `<article class="device-card catalog-card ${selected?"selected":""}">
    <button class="device-select" type="button" data-select-device="${d.id}" aria-pressed="${selected}">
      <div class="device-art device-art-${escapeHtml(d.type)}${lightModeClass}">${deviceArtwork(d.type)}</div>
      <h3>${escapeHtml(d.name)}</h3>
      <p>${escapeHtml(d.room)}</p>
    </button>
    <div class="device-footer"><small>${escapeHtml(deviceStatusLabel(d))}</small><button class="toggle ${d.status?"on":""}" data-toggle="${d.id}" aria-label="Переключить ${escapeHtml(d.name)}" ${canControl?"":"disabled"}></button></div>
  </article>`;
}
function deviceImage(type) {
  const images={light:"lamp.png",thermostat:"temp.png",camera:"camera.png",socket:"power-socket.png",lock:"lock.png",speaker:"speaker.png",motion:"motion-sensor.png",sensor:"door-sensor.png",cleaner:"cleaner.png"};
  return images[type]||"check.png";
}
function deviceArtwork(type) {
  return `<img src="/img/${deviceImage(type)}" alt="" aria-hidden="true">`;
}
function deviceState(device) {
  try {
    const state=JSON.parse(device?.state_json||"{}");
    return state&&typeof state==="object"&&!Array.isArray(state)?state:{};
  } catch { return {}; }
}
function deviceStatusLabel(device) {
  if(device.type==="lock") return Number(device.status)?"Закрыта":"Открыта";
  if(device.type==="camera") return Number(device.status)?"Включена":"Выключена";
  if(device.type==="cleaner") {
    const state=deviceState(device);
    if(state.cleaning) return `Убирает: ${state.currentRoute||"маршрут"}`;
    return Number(device.status)?"Готов к уборке":"На базе";
  }
  return Number(device.status)?"Активно":"Выключено";
}
function renderDeviceDetail(device) {
  if(!device) {
    $("#deviceDetail").innerHTML='<p class="empty">Выберите устройство, чтобы посмотреть подробности.</p>';
    return;
  }
  const isLight=device.type==="light";
  if(isLight) {
    const state=deviceState(device);
    selectedLightMode=state.mode||"warm";
    lightBrightness=Number(state.brightness)||75;
  }
  const status=["cleaner","lock","camera"].includes(device.type)?deviceStatusLabel(device):device.status?(isLight?"Включена":"Активно"):"Выключено";
  const image=isLight?"lamp-detail.png":deviceImage(device.type);
  const canControl=currentUser.role!=="observer";
  const detailArtMode=isLight?` light-mode-${selectedLightMode}`:"";
  const brightnessStyle=isLight?` style="--lamp-brightness:${lightBrightness/100}"`:"";
  const cleanerState=device.type==="cleaner"?deviceState(device):{};
  const speakerState=device.type==="speaker"?deviceState(device):{};
  const thermostatState=device.type==="thermostat"?deviceState(device):{};
  const currentTemperature=Number(thermostatState.temperature??Number.parseFloat(String(device.value||"")));
  const thermostatTemperature=Number.isFinite(currentTemperature)?currentTemperature:22;
  const cleanerRoutes=Array.isArray(cleanerState.routes)?cleanerState.routes:["Кухня","Спальня","Гостиная","Полный маршрут"];
  $("#deviceDetail").innerHTML=`
    <div class="device-detail-heading"><h2>${escapeHtml(device.name)}</h2><p>${escapeHtml(device.room)}</p></div>
    <div class="device-detail-art ${isLight?"photo-art":"icon-art"}${detailArtMode}"${brightnessStyle}><img src="/img/${image}" alt="${escapeHtml(device.name)}"></div>
    <div class="detail-status-row"><span><i class="${device.status?"is-on":""}"></i>${status}</span><button class="toggle ${device.status?"on":""}" data-toggle="${device.id}" aria-label="Переключить ${escapeHtml(device.name)}" ${canControl?"":"disabled"}></button></div>
    ${device.type==="thermostat"?`<div class="thermostat-controls">
      <label class="brightness-label" for="thermostatTemperature"><span>Температура в доме</span><output id="thermostatTemperatureValue">${thermostatTemperature}°C</output></label>
      <input id="thermostatTemperature" type="range" min="5" max="35" step="0.5" value="${thermostatTemperature}" aria-label="Температура в доме" ${canControl?"":"disabled"}>
    </div>`:""}
    ${device.type==="cleaner"?`<div class="cleaner-controls">
      <label for="cleanerRoute">Маршрут</label>
      <select id="cleanerRoute" ${canControl?"":"disabled"}>${cleanerRoutes.map(route=>`<option value="${escapeHtml(route)}" ${route===cleanerState.currentRoute?"selected":""}>${escapeHtml(route)}</option>`).join("")}</select>
      <button type="button" class="create-scenario-button cleaner-run-button" data-run-cleaner="${device.id}" ${canControl?"":"disabled"}>${cleanerState.cleaning?"Убирает: "+escapeHtml(cleanerState.currentRoute||"маршрут"):"▶ Запустить маршрут"}</button>
      <div class="cleaner-add-route"><input id="newCleanerRoute" maxlength="40" placeholder="Например, Детская" aria-label="Название нового маршрута" ${canControl?"":"disabled"}><button type="button" data-add-cleaner-route="${device.id}" ${canControl?"":"disabled"}>Добавить</button></div>
    </div>`:isLight?`<div class="light-settings">
      <label class="brightness-label" for="brightnessRange"><span>Яркость</span><output id="brightnessValue">${lightBrightness}%</output></label>
      <input id="brightnessRange" type="range" min="1" max="100" value="${lightBrightness}" aria-label="Яркость лампы" ${canControl?"":"disabled"}>
      <div class="detail-modes"><h3>Режимы</h3>
        <button type="button" class="${selectedLightMode==="warm"?"active":""}" data-light-mode="warm" ${canControl?"":"disabled"}><i class="warm"></i>Тёплый свет</button>
        <button type="button" class="${selectedLightMode==="cool"?"active":""}" data-light-mode="cool" ${canControl?"":"disabled"}><i class="cool"></i>Холодный свет</button>
        <button type="button" class="${selectedLightMode==="night"?"active":""}" data-light-mode="night" ${canControl?"":"disabled"}><i class="night"></i>Ночной режим</button>
      </div>
    </div>`:device.type==="speaker"?`<div class="speaker-controls">
      <div><span>Музыка</span><button type="button" class="create-scenario-button speaker-control-button" data-speaker-music="${device.id}" data-enabled="${speakerState.playback!=="playing"}" ${canControl?"":"disabled"}>${speakerState.playback==="playing"?"Выключить музыку":"Включить музыку"}</button></div>
      <div><span>Bluetooth</span><button type="button" class="create-scenario-button speaker-control-button" data-speaker-bluetooth="${device.id}" data-enabled="${!speakerState.bluetooth}" ${canControl?"":"disabled"}>${speakerState.bluetooth?"Выключить Bluetooth":"Включить Bluetooth"}</button></div>
    </div>`:`<div class="detail-extra"><span>Состояние</span><b>${escapeHtml(device.value||status)}</b></div>`}
    ${canControl?`<button type="button" class="device-delete-button" data-delete-device="${device.id}">Удалить устройство</button>`:""}`;
}
const deviceCategoryByType={light:"lighting",thermostat:"climate",camera:"security",lock:"security",motion:"security",sensor:"security",speaker:"entertainment",socket:"power",cleaner:"cleaning"};
function renderDeviceCatalog() {
  const visibleDevices=dashboard.devices.filter(d=>activeCategory==="all"||deviceCategoryByType[d.type]===activeCategory);
  if(!visibleDevices.some(d=>d.id===selectedDeviceId)) selectedDeviceId=visibleDevices[0]?.id??null;
  const selected=visibleDevices.find(device=>device.id===selectedDeviceId);
  if(selected?.type==="light") {
    const state=deviceState(selected);
    selectedLightMode=state.mode||"warm";
    lightBrightness=Number(state.brightness)||75;
  }
  $("#allDevices").innerHTML=visibleDevices.map(catalogDeviceCard).join("")||'<p class="empty">В этой категории пока нет устройств.</p>';
  renderDeviceDetail(visibleDevices.find(d=>d.id===selectedDeviceId));
  $$("[data-category]").forEach(b=>b.classList.toggle("active",b.dataset.category===activeCategory));
  $("#addDeviceBtn").disabled=currentUser.role==="observer";
}
function escapeHtml(s) { return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function activityRows(items) {
  if(!items.length) return '<p class="empty">Пока нет событий.</p>';
  return items.map(item=>{
    const scenarioEvent=String(item.event_type||item.kind||"").startsWith("scenario")||String(item.event_type||"").startsWith("execution");
    const icon=scenarioEvent?"check.png":item.device_id||item.kind==="device"?"walk.png":"door.png";
    const time=new Date(String(item.created_at||"").replace(" ","T")+"Z");
    const timeText=Number.isNaN(time.getTime())?"":time.toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"});
    return `<button type="button" class="activity-row activity-open" data-activity-id="${item.event_type?Number(item.id):""}">
      <span class="activity-icon ${scenarioEvent?"scenario":item.event_type==="sensor.triggered"?"info":""}"><img src="/img/${icon}" alt="" aria-hidden="true"></span>
      <span class="activity-copy"><b>${escapeHtml(item.message)}</b></span><time>${timeText}</time>
    </button>`;
  }).join("");
}
function conditionLabel(condition) {
  const data={...condition,...(condition.config||{})};
  const labels={
    time:"По времени",motion_detected:"Обнаружено движение",
    door_open:"Дверь открыта",door_closed:"Дверь закрыта",temperature_above:"Температура выше порога",
    temperature_below:"Температура ниже порога",
    brightness_above:"Яркость лампы выше порога",
    speaker_phrase:"Фраза на колонке",
    manual:"Ручной запуск"
  };
  const device=dashboard.devices.find(item=>item.id===Number(data.deviceId));
  if(data.type==="time") return `${data.time||"—"} · ${(data.days||[]).map(day=>({mon:"Пн",tue:"Вт",wed:"Ср",thu:"Чт",fri:"Пт",sat:"Сб",sun:"Вс"}[day]||day)).join(", ")}`;
  if(data.type.startsWith("temperature_")) return `${labels[data.type]} ${data.threshold}°C${device?` · ${device.name}`:""}`;
  if(data.type==="brightness_above") return `${labels[data.type]} ${data.threshold}%${device?` · ${device.name}`:""}`;
  if(data.type==="speaker_phrase") return `${labels[data.type]} «${data.phrase||"—"}»${device?` · ${device.name}`:""}`;
  return `${labels[data.type]||data.type}${device?` · ${device.name}`:""}`;
}
function actionLabel(action) {
  const labels={
    light_on:"Включить лампу",light_off:"Выключить лампу",brightness:`Яркость ${action.brightness||"—"}%`,
    light_mode:`Режим: ${{warm:"Тёплый",cool:"Холодный",night:"Ночной"}[action.mode]||action.mode||"—"}`,
    light_color:`Цвет лампы: ${{warm:"Тёплый",cool:"Холодный",night:"Ночной"}[action.mode]||"—"}`,
    speaker_music:"Включить музыку",
    thermostat_set:`Температура ${action.temperature||"—"}°C`,
    security_arm:"Включить дверь и камеру (охрану)",
    motion_notification:"Уведомить о движении",door_notification:"Уведомить об открытии двери",
    all_off:"Выключить все устройства",devices_on:"Включить выбранные устройства",
    cleaner_start:`Запустить робот-пылесос · ${action.route||""}`,
    notify:`Уведомление: ${action.message||""}`,delay:`Пауза ${action.seconds||"—"} сек.`
  };
  const device=dashboard.devices.find(item=>item.id===Number(action.deviceId));
  const deviceLabel=["light_on","light_off","brightness","light_mode","light_color","speaker_music","thermostat_set","cleaner_start"].includes(action.type)&&device?
    ` · ${device.name} · ${device.room} · ${Number(device.status)?"Вкл.":"Выкл."}`:"";
  const selectedDevices=Array.isArray(action.deviceIds)?action.deviceIds.map(id=>dashboard.devices.find(item=>item.id===Number(id))).filter(Boolean):[];
  const selectedDeviceLabel=action.type==="security_arm"&&selectedDevices.length
    ?` · ${selectedDevices.map(item=>item.name).join(", ")}`:"";
  return `${labels[action.type]||action.type}${deviceLabel}${selectedDeviceLabel}`;
}
function executionActionLabel(step) {
  const result=step.result||{},state=result.state||{};
  const device=result.deviceId?dashboard.devices.find(item=>item.id===Number(result.deviceId)):null;
  const deviceLabel=device?` · ${device.name} · ${device.room}`:"";
  const linkedDevices=Array.isArray(result.deviceIds)?result.deviceIds.map(id=>dashboard.devices.find(item=>item.id===Number(id))).filter(Boolean):[];
  const linkedDeviceLabel=linkedDevices.length?` · ${linkedDevices.map(item=>`${item.name} (${item.room})`).join(", ")}`:"";
  if(step.action_type==="brightness"&&state.brightness) return `Яркость установлена: ${state.brightness}%${deviceLabel}`;
  if(step.action_type==="light_mode"&&state.mode) return `Режим освещения: ${{warm:"Тёплый",cool:"Холодный",night:"Ночной"}[state.mode]||state.mode}${deviceLabel}`;
  if(step.action_type==="light_color"&&state.mode) return `Цвет лампы: ${{warm:"Тёплый",cool:"Холодный",night:"Ночной"}[state.mode]||state.mode}${deviceLabel}`;
  if(step.action_type==="speaker_music"&&result.voiceCommand) return `Команда колонке: «${result.voiceCommand}»${deviceLabel}`;
  if(step.action_type==="thermostat_set"&&result.temperature!==undefined) return `Температура: ${result.temperature}°C${deviceLabel}`;
  if(step.action_type==="cleaner_start") return `Пылесос запущен по маршруту «${result.route||"—"}»${deviceLabel}`;
  if(step.action_type==="delay"&&result.delayedSeconds) return `Задержка: ${result.delayedSeconds} сек.`;
  if(["notify","motion_notification","door_notification"].includes(step.action_type)&&result.notification) return `Уведомление: ${result.notification}`;
  if(step.action_type==="security_arm") return `Охрана включена: дверь и камера${linkedDeviceLabel}`;
  if(["light_on","light_off"].includes(step.action_type)) return `${step.action_type==="light_on"?"Лампа включена":"Лампа выключена"}${deviceLabel}`;
  if(step.action_type==="all_off"||step.action_type==="devices_on") return `Изменено устройств: ${result.devicesChanged||0}${linkedDeviceLabel}`;
  return `${actionLabel({type:step.action_type})}${deviceLabel}`;
}
function formatDate(value) {
  if(!value) return "Ещё не запускался";
  const date=new Date(String(value).replace(" ","T")+"Z");
  return Number.isNaN(date.getTime())?"—":date.toLocaleString("ru-RU",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"});
}
function triggerReasonLabel(reason) {
  return ({manual:"Вручную",schedule:"По расписанию",sensor:"По датчику",vk:"Из VK"})[reason]||reason||"—";
}
function eventTypeLabel(type) {
  return ({
    "scenario.created":"Сценарий создан","scenario.updated":"Сценарий изменён",
    "scenario.deleted":"Сценарий удалён","scenario.toggled":"Статус сценария изменён",
    "execution.started":"Запуск сценария","execution.completed":"Сценарий выполнен",
    "execution.error":"Ошибка сценария","execution.cancelled":"Запуск отменён",
    "device.changed":"Состояние устройства изменено","device.route_added":"Добавлен маршрут уборки","device.brightness_changed":"Изменена яркость",
    "device.music_changed":"Изменено воспроизведение музыки","device.bluetooth_changed":"Изменён Bluetooth",
    "device.light_mode_changed":"Изменён режим освещения","device.temperature_changed":"Изменена температура",
    "sensor.triggered":"Событие датчика","security.changed":"Состояние охраны изменено",
    "user.access_changed":"Изменён доступ пользователя",
    "notification.created":"Уведомление создано"
  })[type]||type;
}
function russianCount(value,forms) {
  const count=Number(value)||0,lastTwo=count%100,last=count%10;
  const index=lastTwo>=11&&lastTwo<=14?2:last===1?0:last>=2&&last<=4?1:2;
  return `${count} ${forms[index]}`;
}
function canManageScenario(scenario) {
  return currentUser.role==="admin"||Number(scenario.owner_user_id)===Number(currentUser.id);
}
function scenarioImage(scenario) {
  return scenarioPresentations[scenario.name]?.image||scenarioIconImages[scenario.icon]||"scenario-sunrise.jpg";
}
function scenarioIconMarkup(icon) {
  const image=scenarioIconImages[icon]||scenarioIconImages.home;
  return `<img src="/img/${image}" alt="" aria-hidden="true">`;
}
function updateScenarioIconPreview() {
  const icon=$("#scenarioForm").elements.icon.value;
  $("#scenarioIconPreview").innerHTML=scenarioIconMarkup(icon);
}
function renderSelectedScenarioSummary() {
  const scenario=dashboard.scenarios.find(item=>item.id===Number(selectedScenarioId));
  const button=$("#editSelectedScenario");
  button.disabled=!scenario||!canManageScenario(scenario);
  if(!scenario) {
    $("#selectedScenarioSummary").innerHTML='<p class="empty">Выберите сценарий, чтобы посмотреть его правила.</p>';
    return;
  }
  const conditions=(scenario.conditions||[]).map(condition=>`<li>${escapeHtml(conditionLabel(condition))}</li>`).join("");
  const actions=(scenario.actions||[]).map((action,index)=>`<li><span>${index+1}.</span>${escapeHtml(actionLabel(action))}</li>`).join("");
  $("#selectedScenarioSummary").innerHTML=`
    <div class="scenario-summary-title"><div><h4>${escapeHtml(scenario.name)}</h4><p>${escapeHtml(scenario.description)}</p></div><button type="button" class="text-button" data-scenario-details="${scenario.id}">Подробнее</button></div>
    <div class="scenario-summary-columns">
      <div><h5>Условие · ${scenario.condition_logic==="OR"?"ИЛИ":"И"}</h5><ul>${conditions||"<li>Нет условий</li>"}</ul></div>
      <div><h5>Действия · ${actions.length?scenario.actions.length:0}</h5><ol>${actions||"<li>Нет действий</li>"}</ol></div>
    </div>`;
}
function selectScenario(scenarioId,scrollToSummary=false) {
  const scenario=dashboard.scenarios.find(item=>item.id===Number(scenarioId));
  if(!scenario) return null;
  selectedScenarioId=scenario.id;
  renderScenarioCards();
  if(scrollToSummary) $("#selectedScenarioSummary").scrollIntoView({behavior:"smooth",block:"nearest"});
  return scenario;
}
function renderScenarioCards() {
  const search=$("#scenarioSearch").value.trim().toLocaleLowerCase("ru");
  const filter=$("#scenarioStatusFilter").value;
  const scenarios=dashboard.scenarios.filter(scenario=>{
    const active=Number(scenario.active)!==0;
    return (filter==="all"||(filter==="active"&&active)||(filter==="inactive"&&!active))&&
      `${scenario.name} ${scenario.description} ${scenario.room}`.toLocaleLowerCase("ru").includes(search);
  });
  if(!scenarios.some(item=>item.id===Number(selectedScenarioId))) selectedScenarioId=scenarios[0]?.id??dashboard.scenarios[0]?.id??null;
  if(!scenarios.length) {
    $("#scenarioGrid").innerHTML='<p class="empty scenario-empty">Ничего не найдено. Измените поиск или создайте сценарий.</p>';
  } else {
    $("#scenarioGrid").innerHTML=scenarios.map(scenario=>{
      const active=Number(scenario.active)!==0;
      const manageable=canManageScenario(scenario);
      const isRunning=runningExecutions.has(scenario.id);
      const hasActions=(scenario.actions||[]).length>0;
      const condition=(scenario.conditions||[])[0];
      return `<article class="scenario-card ${active?"":"inactive"} ${Number(selectedScenarioId)===scenario.id?"selected":""}" data-select-scenario="${scenario.id}" tabindex="0" aria-label="Показать условия и действия сценария «${escapeHtml(scenario.name)}»">
        <div class="scenario-card-image"><img src="/img/${scenarioImage(scenario)}" alt="" aria-hidden="true"></div>
        <div class="scenario-card-body">
          <div class="scenario-card-heading"><h3>${escapeHtml(scenario.name)}</h3>
            ${manageable&&hasActions?`<button type="button" class="toggle scenario-switch ${active?"on":""}" data-scenario-toggle="${scenario.id}" aria-label="${active?"Отключить":"Включить"} сценарий ${escapeHtml(scenario.name)}" aria-pressed="${active}"></button>`:`<span class="scenario-state ${active?"":"off"}">${hasActions?(active?"Активен":"Выключен"):"Настройте действия"}</span>`}
          </div>
          <p>${escapeHtml(scenario.description)}</p>
          <div class="scenario-card-meta"><span>${escapeHtml(condition?conditionLabel(condition):"Без условий")}</span><span>${escapeHtml(russianCount((scenario.actions||[]).length,["действие","действия","действий"]))} · ${escapeHtml(russianCount(scenario.run_count||0,["запуск","запуска","запусков"]))}</span><span>Последний: ${escapeHtml(formatDate(scenario.last_run_at))}</span></div>
          <div class="scenario-card-actions">
            <button type="button" data-run="${scenario.id}" ${currentUser.role==="observer"||isRunning||!hasActions?"disabled":""}>${isRunning?"Выполняется…":hasActions?"▶ Запустить":"Сначала настройте"}</button>
            <button type="button" data-scenario-details="${scenario.id}">Подробнее</button>
          </div>
        </div>
      </article>`;
    }).join("");
  }
  renderSelectedScenarioSummary();
  dashboard.scenarios.forEach(scenario=>{
    if(scenario.last_execution?.status==="running"&&!runningExecutions.has(scenario.id)) {
      runningExecutions.add(scenario.id);
      window.setTimeout(()=>monitorExecution(scenario.last_execution.id,scenario.id),0);
    }
  });
}
function render() {
  const devices=dashboard.devices;
  updateHomeGreeting();
  const thermostat=devices.find(device=>device.type==="thermostat");
  const temperatureState=deviceState(thermostat);
  const temperature=thermostat&&temperatureState.temperature!==undefined&&temperatureState.temperature!==null&&Number.isFinite(Number(temperatureState.temperature))
    ? Number(temperatureState.temperature)
    : thermostat?Number.parseFloat(String(thermostat.value||"")):NaN;
  const hasTemperature=Number.isFinite(temperature);
  $("#homeTemperature").textContent=hasTemperature?`${temperature}°C`:"Нет данных";
  $("#homeTemperature").classList.toggle("compact-metric-value",!hasTemperature);
  $("#homeThermostatRoom").textContent=thermostat?`${thermostat.room} · ${Number(thermostat.status)?"Вкл.":"Выкл."}`:"Термостат не подключён";
  const light=devices.find(device=>device.type==="light");
  $("#homeLightStatus").textContent=light?(Number(light.status)?"Включена":"Выключена"):"Нет данных";
  $("#homeLightRoom").textContent=light?`${light.name} · ${light.room}`:"Лампа не подключена";
  const securityKnown=["armed","disarmed"].includes(dashboard.security);
  const securityArmed=dashboard.security==="armed";
  $("#homeSecurityTitle").textContent=securityKnown?(securityArmed?"Охрана включена":"Охрана выключена"):"Нет данных";
  $("#homeSecuritySubtitle").textContent=securityKnown?(securityArmed?"Дом под охраной":"Дом без охраны"):"Состояние охраны недоступно";
  $("#onlineCount").innerHTML=`${devices.filter(d=>Number(d.status)!==0).length}<small> / ${devices.length}</small>`;
  $("#deviceTotal").textContent=`${devices.length} устройств`;
  $("#homeAddDeviceBtn").classList.toggle("hidden",currentUser.role==="observer");
  $("#homeDevices").innerHTML=devices.length
    ?devices.slice(0,4).map(deviceCard).join("")
    :`<div class="home-device-empty">
      <span class="home-device-empty-icon" aria-hidden="true">＋</span>
      <div><h3>${currentUser.role==="observer"?"В доме пока нет устройств":"Начните с первого устройства"}</h3>
        <p>${currentUser.role==="observer"?"Попросите администратора добавить устройства в этот дом.":"Добавьте лампу, датчик или другое устройство — и настройте свой умный дом."}</p></div>
      ${currentUser.role==="observer"?"":'<button type="button" class="create-scenario-button" data-open-device-dialog>＋ Добавить устройство</button>'}
    </div>`;
  renderDeviceCatalog();
  const activity=dashboard.activity?.length?dashboard.activity:dashboard.notifications;
  $("#homeActivity").innerHTML=activityRows(activity.slice(0,3));
  $("#allActivity").innerHTML=activityRows(activity);
  renderScenarioCards();
  $("#createScenarioBtn").disabled=currentUser.role==="observer";
  bindActions();
}
function bindActions() {
  bindCatalogActions();
  $$("#homeDevices [data-toggle]").forEach(bindDeviceToggle);
}
function bindCatalogActions() {
  $$("[data-select-device]").forEach(b=>b.addEventListener("click",()=>{
    selectedDeviceId=Number(b.dataset.selectDevice);
    renderDeviceCatalog();
    bindCatalogActions();
  }));
  const brightness=$("#brightnessRange");
  if(brightness) brightness.addEventListener("input",()=>{
    lightBrightness=Number(brightness.value);
    $("#brightnessValue").textContent=`${lightBrightness}%`;
    $("#deviceDetail .device-detail-art.photo-art")?.style.setProperty("--lamp-brightness",String(lightBrightness/100));
  });
  if(brightness) brightness.addEventListener("change",async()=>{
    const device=dashboard.devices.find(item=>item.id===selectedDeviceId);
    if(!device) return;
    try {
      await api(`/api/devices/${device.id}`,{method:"PATCH",body:JSON.stringify({brightness:lightBrightness})});
      await loadDashboard();
      toast("Яркость сохранена.");
    } catch(error) { toast(error.message); }
  });
  const thermostatTemperature=$("#thermostatTemperature");
  if(thermostatTemperature) {
    thermostatTemperature.addEventListener("input",()=>{
      $("#thermostatTemperatureValue").textContent=`${thermostatTemperature.value}°C`;
    });
    thermostatTemperature.addEventListener("change",async()=>{
      const device=dashboard.devices.find(item=>item.id===selectedDeviceId);
      if(!device) return;
      try {
        await api(`/api/devices/${device.id}`,{
          method:"PATCH",body:JSON.stringify({temperature:Number(thermostatTemperature.value)})
        });
        await loadDashboard();
        toast("Температура в доме изменена.");
      } catch(error) { toast(error.message); }
    });
  }
  $$("[data-light-mode]").forEach(button=>button.addEventListener("click",async()=>{
    const device=dashboard.devices.find(item=>item.id===selectedDeviceId);
    if(!device) return;
    try {
      await api(`/api/devices/${device.id}`,{method:"PATCH",body:JSON.stringify({mode:button.dataset.lightMode})});
      await loadDashboard();
      toast("Режим освещения сохранён.");
    } catch(error) { toast(error.message); }
  }));
  $$("[data-speaker-music]").forEach(button=>button.addEventListener("click",async()=>{
    try {
      await api(`/api/devices/${button.dataset.speakerMusic}`,{
        method:"PATCH",body:JSON.stringify({music:button.dataset.enabled==="true"})
      });
      await loadDashboard();
      toast(button.dataset.enabled==="true"?"Музыка включена.":"Музыка выключена.");
    } catch(error) { toast(error.message); }
  }));
  $$("[data-speaker-bluetooth]").forEach(button=>button.addEventListener("click",async()=>{
    try {
      await api(`/api/devices/${button.dataset.speakerBluetooth}`,{
        method:"PATCH",body:JSON.stringify({bluetooth:button.dataset.enabled==="true"})
      });
      await loadDashboard();
      toast(button.dataset.enabled==="true"?"Bluetooth включён.":"Bluetooth выключен.");
    } catch(error) { toast(error.message); }
  }));
  const cleanerRun=$("#deviceDetail [data-run-cleaner]");
  if(cleanerRun) cleanerRun.addEventListener("click",async()=>{
    const route=$("#cleanerRoute").value;
    try {
      await api(`/api/devices/${cleanerRun.dataset.runCleaner}`,{method:"PATCH",body:JSON.stringify({route})});
      await loadDashboard();
      toast(`Уборка запущена: ${route}.`);
    } catch(error) { toast(error.message); }
  });
  const addCleanerRoute=$("#deviceDetail [data-add-cleaner-route]");
  if(addCleanerRoute) addCleanerRoute.addEventListener("click",async()=>{
    const route=$("#newCleanerRoute").value.trim();
    try {
      await api(`/api/devices/${addCleanerRoute.dataset.addCleanerRoute}`,{method:"PATCH",body:JSON.stringify({addRoute:route})});
      await loadDashboard();
      toast(`Маршрут «${route}» добавлен.`);
    } catch(error) { toast(error.message); }
  });
  const deleteDevice=$("#deviceDetail [data-delete-device]");
  if(deleteDevice) deleteDevice.addEventListener("click",async()=>{
    const device=dashboard.devices.find(item=>item.id===Number(deleteDevice.dataset.deleteDevice));
    if(!device||!await confirmModal({
      title:"Удалить устройство?",
      message:`Устройство «${device.name}» будет удалено из вашего умного дома.`,
      confirmLabel:"Удалить устройство"
    })) return;
    try {
      try {
        await api(`/api/devices/${device.id}`,{method:"DELETE",body:"{}"});
      } catch(error) {
        if(error.status!==409||!error.data?.requiresConfirmation) throw error;
        const confirmed=await confirmModal({
          title:"Отвязать устройство от сценариев?",
          message:error.message,
          confirmLabel:"Удалить и отвязать"
        });
        if(!confirmed) return;
        await api(`/api/devices/${device.id}`,{
          method:"DELETE",body:JSON.stringify({removeScenarioReferences:true})
        });
      }
      selectedDeviceId=null;
      await loadDashboard();
      toast("Устройство удалено.");
    } catch(error) { toast(error.message); }
  });
  $$("#allDevices [data-toggle], #deviceDetail [data-toggle]").forEach(bindDeviceToggle);
}
const conditionOptions=[
  ["time","По времени"],["motion_detected","Обнаружено движение"],
  ["door_open","Дверь открыта"],["door_closed","Дверь закрыта"],["temperature_above","Температура выше"],
  ["temperature_below","Температура ниже"],
  ["brightness_above","Яркость лампы выше"],
  ["speaker_phrase","Фраза на колонке"],
  ["manual","Ручной запуск"]
];
const actionOptions=[
  ["light_on","Включить лампу"],["light_off","Выключить лампу"],["brightness","Яркость лампы"],
  ["light_mode","Режим освещения"],["light_color","Цвет лампы"],["thermostat_set","Установить температуру"],
  ["speaker_music","Включить музыку"],
  ["security_arm","Включить дверь и камеру (охрану)"],
  ["motion_notification","Уведомление о движении"],["door_notification","Уведомление об открытии двери"],
  ["all_off","Выключить все устройства"],["devices_on","Включить устройства"],["notify","Отправить уведомление"],
  ["cleaner_start","Запустить робот-пылесос"],["delay","Задержка"]
];
const dayOptions=[["mon","Пн"],["tue","Вт"],["wed","Ср"],["thu","Чт"],["fri","Пт"],["sat","Сб"],["sun","Вс"]];
function optionList(options,selected) {
  return options.map(([value,label])=>`<option value="${value}" ${selected===value?"selected":""}>${label}</option>`).join("");
}
function conditionDeviceTypes(type) {
  if(type.startsWith("motion")) return ["motion"];
  if(type.startsWith("door")) return ["sensor","door"];
  if(type.startsWith("temperature")) return ["thermostat"];
  if(type==="brightness_above") return ["light"];
  if(type==="speaker_phrase") return ["speaker"];
  return [];
}
function deviceSelect(types,selected,field="deviceId",required=true,emptyLabel="Выберите устройство") {
  const devices=dashboard.devices.filter(device=>types.includes(device.type));
  return `<select data-field="${field}" ${required?"required":""}><option value="">${emptyLabel}</option>${devices.map(device=>`<option value="${device.id}" ${Number(selected)===device.id?"selected":""}>${escapeHtml(device.name)} · ${escapeHtml(device.room)}</option>`).join("")}</select>`;
}
function conditionControls(condition) {
  const type=condition.type;
  if(type==="time") {
    const days=condition.days||dayOptions.map(([value])=>value);
    return `<label>Время<input data-field="time" type="time" value="${escapeHtml(condition.time||"07:00")}" required></label>
      <div class="builder-days"><span>Дни недели</span><div>${dayOptions.map(([value,label])=>`<label><input type="checkbox" data-field="day" value="${value}" ${days.includes(value)?"checked":""}><span>${label}</span></label>`).join("")}</div></div>`;
  }
  if(type==="speaker_phrase") {
    return `<label>Колонка${deviceSelect(["speaker"],condition.deviceId)}</label>
      <label>Фраза после названия колонки<input data-field="phrase" maxlength="120" value="${escapeHtml(condition.phrase||"")}" placeholder="например, включи свет" required></label>
      <p class="builder-hint">Добавляйте каждую фразу отдельным условием. Скажите имя колонки, затем эту фразу.</p>`;
  }
  const types=conditionDeviceTypes(type);
  if(types.length) {
    const temperature=type.startsWith("temperature");
    const threshold=temperature||type==="brightness_above";
    const unit=temperature?"°C":"%";
    const min=temperature?"-30":"1";
    const max=temperature?"60":"100";
    const targetLabel=type==="brightness_above"?"Лампа (необязательно)":temperature?"Датчик":"Устройство";
    const defaultThreshold=temperature?22:20;
    const step=temperature?"0.1":"1";
    const deviceField=deviceSelect(types,condition.deviceId,"deviceId",type!=="brightness_above",type==="brightness_above"?"Любая лампа":"Выберите устройство");
    return `<label>${targetLabel}${deviceField}</label>${threshold?`<label>Порог, ${unit}<input data-field="threshold" type="number" step="${step}" min="${min}" max="${max}" value="${escapeHtml(condition.threshold??defaultThreshold)}" required></label>`:""}`;
  }
  return '<p class="builder-hint">Сценарий запустится только вручную.</p>';
}
function renderConditionEditor() {
  $("#conditionsEditor").innerHTML=editorConditions.map((condition,index)=>`
    <div class="scenario-editor-row" data-condition-row>
      <div class="scenario-editor-row-heading"><select data-field="type">${optionList(conditionOptions,condition.type)}</select>
        <button type="button" class="builder-remove-button" data-remove-condition="${index}" aria-label="Удалить условие" ${editorConditions.length===1?"disabled":""}>×</button></div>
      <div class="scenario-editor-fields">${conditionControls(condition)}</div>
    </div>`).join("");
}
function actionDeviceTypes(type) {
  if(["light_on","light_off","brightness","light_mode","light_color"].includes(type)) return ["light"];
  if(type==="speaker_music") return ["speaker"];
  if(type==="thermostat_set") return ["thermostat"];
  if(type==="cleaner_start") return ["cleaner"];
  return [];
}
function actionControls(action) {
  const type=action.type, types=actionDeviceTypes(type);
  if(types.length) {
    let extra="";
    if(type==="brightness") extra=`<label>Яркость, %<input data-field="brightness" type="number" min="1" max="100" step="1" value="${escapeHtml(action.brightness??60)}" required></label>`;
    if(type==="light_mode") extra=`<label>Режим<select data-field="mode"><option value="warm" ${action.mode==="warm"?"selected":""}>Тёплый</option><option value="cool" ${action.mode==="cool"?"selected":""}>Холодный</option><option value="night" ${action.mode==="night"?"selected":""}>Ночной</option></select></label>`;
    if(type==="light_color") extra=`<label>Цвет лампы<select data-field="mode" required><option value="warm" ${action.mode==="warm"?"selected":""}>Тёплый</option><option value="cool" ${action.mode==="cool"?"selected":""}>Холодный</option><option value="night" ${action.mode==="night"?"selected":""}>Ночной</option></select></label>`;
    if(type==="thermostat_set") extra=`<label>Температура, °C<input data-field="temperature" type="number" min="5" max="35" step="0.5" value="${escapeHtml(action.temperature??22)}" required></label>`;
    if(type==="cleaner_start") {
      const cleaner=dashboard.devices.find(device=>device.id===Number(action.deviceId)&&device.type==="cleaner");
      const state=deviceState(cleaner);
      const routes=Array.isArray(state.routes)?state.routes:["Кухня","Спальня","Гостиная","Полный маршрут"];
      const selectedRoute=action.route||state.currentRoute||routes[0];
      extra=`<label>Маршрут<select data-field="route" required>${routes.map(route=>`<option value="${escapeHtml(route)}" ${route===selectedRoute?"selected":""}>${escapeHtml(route)}</option>`).join("")}</select></label>`;
    }
    return `<label>${type==="speaker_music"?"Колонка":"Устройство"}${deviceSelect(types,action.deviceId)}</label>${extra}`;
  }
  if(type==="security_arm") {
    const securityDevices=dashboard.devices.filter(device=>["lock","camera"].includes(device.type));
    return `<fieldset class="builder-device-checks"><legend>Выберите замок и камеру</legend>${securityDevices.map(device=>`<label><input type="checkbox" data-field="deviceId" value="${device.id}" ${(action.deviceIds||[]).map(Number).includes(device.id)?"checked":""}><span>${escapeHtml(device.type==="lock"?"Дверь":"Камера")}: ${escapeHtml(device.name)} · ${escapeHtml(device.room)}</span></label>`).join("")||'<p class="builder-hint">Добавьте в дом замок и камеру.</p>'}</fieldset>`;
  }
  if(type==="devices_on") return `<fieldset class="builder-device-checks"><legend>Выберите устройства</legend>${dashboard.devices.map(device=>`<label><input type="checkbox" data-field="deviceId" value="${device.id}" ${(action.deviceIds||[]).map(Number).includes(device.id)?"checked":""}><span>${escapeHtml(device.name)} · ${escapeHtml(device.room)}</span></label>`).join("")||'<p class="builder-hint">Устройства не найдены.</p>'}</fieldset>`;
  if(type==="notify") return `<label>Текст уведомления<input data-field="message" maxlength="200" value="${escapeHtml(action.message||"")}" placeholder="Например, движение в прихожей" required></label>`;
  if(type==="delay") return `<label>Задержка, секунд<input data-field="seconds" type="number" min="1" max="60" step="1" value="${escapeHtml(action.seconds??5)}" required></label>`;
  return `<p class="builder-hint">Действие выполнится автоматически при запуске сценария.</p>`;
}
function renderActionEditor() {
  $("#actionsEditor").innerHTML=editorActions.length?editorActions.map((action,index)=>`
    <div class="scenario-editor-row" data-action-row>
      <div class="scenario-editor-row-heading"><span class="builder-action-number">${index+1}</span><select data-field="type">${optionList(actionOptions,action.type)}</select>
        <button type="button" class="builder-remove-button" data-remove-action="${index}" aria-label="Удалить действие">×</button></div>
      <div class="scenario-editor-fields">${actionControls(action)}</div>
    </div>`).join(""):'<p class="builder-hint">Действий пока нет. Добавьте действие и выберите свои устройства.</p>';
}
function readConditionRows() {
  return $$("#conditionsEditor [data-condition-row]").map(row=>{
    const type=row.querySelector('[data-field="type"]').value;
    const config={};
    row.querySelectorAll("[data-field]").forEach(field=>{
      if(field.dataset.field==="type") return;
      if(field.dataset.field==="day") return;
      config[field.dataset.field]=field.value;
    });
    if(type==="time") config.days=[...row.querySelectorAll('[data-field="day"]:checked')].map(field=>field.value);
    if(config.threshold!==undefined) config.threshold=Number(config.threshold);
    if(config.deviceId!==undefined) config.deviceId=Number(config.deviceId);
    return {type,...config};
  });
}
function readActionRows() {
  return $$("#actionsEditor [data-action-row]").map(row=>{
    const type=row.querySelector('[data-field="type"]').value;
    const config={};
    row.querySelectorAll("[data-field]").forEach(field=>{
      if(field.dataset.field==="type") return;
      if(field.type==="checkbox") return;
      config[field.dataset.field]=field.value;
    });
    if(["devices_on","security_arm"].includes(type)) config.deviceIds=[...row.querySelectorAll('[data-field="deviceId"]:checked')].map(field=>Number(field.value));
    ["brightness","temperature","seconds"].forEach(key=>{if(config[key]!==undefined) config[key]=Number(config[key]);});
    if(config.deviceId!==undefined) config.deviceId=Number(config.deviceId);
    return {type,...config};
  });
}
function updateScenarioRooms(selected) {
  const rooms=[...new Set(["Весь дом",...dashboard.devices.map(device=>device.room).filter(Boolean),...(selected?[selected]:[])])];
  $("#scenarioRoom").innerHTML=rooms.map(room=>`<option value="${escapeHtml(room)}" ${room===selected?"selected":""}>${escapeHtml(room)}</option>`).join("");
}
function openScenarioEditor(scenario=null) {
  scenarioEditorId=scenario?.id??null;
  const form=$("#scenarioForm");
  form.reset();
  form.elements.name.value=scenario?.name||"";
  form.elements.description.value=scenario?.description||"";
  const supportedIcons=["sunrise","moon","home","star","shield"];
  form.elements.icon.value=supportedIcons.includes(scenario?.icon)?scenario.icon:"sunrise";
  updateScenarioIconPreview();
  form.elements.conditionLogic.value=scenario?.condition_logic||"AND";
  updateScenarioRooms(scenario?.room||"Весь дом");
  const supportedConditions=new Set(conditionOptions.map(([type])=>type));
  editorConditions=(scenario?.conditions||[{type:"manual"}]).map(condition=>({
    ...condition,type:supportedConditions.has(condition.type)?condition.type:"manual",days:[...(condition.days||[])]
  }));
  editorActions=(scenario?scenario.actions:[{type:"notify",message:"Сценарий запущен"}])
    .map(action=>({...action,deviceIds:[...(action.deviceIds||[])]}));
  $("#scenarioDialogTitle").textContent=scenario?"Редактировать сценарий":"Новый сценарий";
  $("#saveScenarioButton").textContent=scenario?"Сохранить изменения":"Создать сценарий";
  $("#scenarioFormMessage").textContent="";
  renderConditionEditor();
  renderActionEditor();
  $("#scenarioDialog").showModal();
}
async function saveScenario(event) {
  event.preventDefault();
  const form=event.currentTarget, values=new FormData(form);
  const body={
    name:values.get("name"),description:values.get("description"),icon:values.get("icon"),
    room:values.get("room"),conditionLogic:values.get("conditionLogic"),
    conditions:readConditionRows(),actions:readActionRows()
  };
  const button=$("#saveScenarioButton");
  button.disabled=true;
  try {
    const editing=Boolean(scenarioEditorId);
    const response=await api(editing?`/api/scenarios/${scenarioEditorId}`:"/api/scenarios",{
      method:editing?"PUT":"POST",body:JSON.stringify(body)
    });
    selectedScenarioId=response.scenario.id;
    $("#scenarioDialog").close();
    await loadDashboard();
    toast(editing?"Изменения сценария сохранены.":"Сценарий создан.");
  } catch(error) {
    $("#scenarioFormMessage").textContent=error.message;
  } finally { button.disabled=false; }
}
async function runScenario(id) {
  if(runningExecutions.has(Number(id))) return;
  runningExecutions.add(Number(id));
  renderScenarioCards();
  try {
    const result=await api(`/api/scenarios/${id}/run`,{method:"POST",body:"{}"});
    toast("Сценарий запущен.");
    if(result.executionId) monitorExecution(result.executionId,Number(id));
  } catch(error) {
    runningExecutions.delete(Number(id));
    renderScenarioCards();
    toast(error.message);
  }
}
async function monitorExecution(executionId,scenarioId) {
  runningExecutions.add(Number(scenarioId));
  renderScenarioCards();
  try {
    const {execution}=await api(`/api/scenario-executions/${executionId}`);
    const completedSteps=(execution.steps||[]).filter(step=>step.status==="completed").length;
    const previousCompletedSteps=executionProgress.get(Number(executionId))||0;
    if(completedSteps>previousCompletedSteps) {
      executionProgress.set(Number(executionId),completedSteps);
      await loadDashboard();
    }
    if(execution.status==="running") {
      window.setTimeout(()=>monitorExecution(executionId,scenarioId),900);
      return;
    }
    runningExecutions.delete(Number(scenarioId));
    executionProgress.delete(Number(executionId));
    await loadDashboard();
    if(execution.status==="error") toast(execution.error_message||"При выполнении сценария возникла ошибка.");
    else if(execution.status==="cancelled") toast("Выполнение сценария отменено.");
    else toast("Сценарий выполнен.");
  } catch(error) {
    runningExecutions.delete(Number(scenarioId));
    executionProgress.delete(Number(executionId));
    renderScenarioCards();
    toast(error.message);
  }
}
function openScenarioDetails(scenario) {
  $("#scenarioDetailsTitle").textContent=scenario.name;
  $("#scenarioDetailsContent").innerHTML=`
    <p class="scenario-detail-description">${escapeHtml(scenario.description)}</p>
    <div class="scenario-detail-facts"><span>${Number(scenario.active)?"Активен":"Выключен"}</span><span>${escapeHtml(scenario.room||"Весь дом")}</span><span>${escapeHtml(russianCount(scenario.run_count||0,["запуск","запуска","запусков"]))}</span><span>Последний запуск: ${escapeHtml(formatDate(scenario.last_run_at))}</span></div>
    <h4>Условия · ${scenario.condition_logic==="OR"?"ИЛИ":"И"}</h4>
    <ul class="scenario-detail-list">${(scenario.conditions||[]).map(condition=>`<li>${escapeHtml(conditionLabel(condition))}</li>`).join("")||"<li>Нет условий</li>"}</ul>
    <h4>Действия по порядку</h4>
    <ol class="scenario-detail-list">${(scenario.actions||[]).map(action=>`<li>${escapeHtml(actionLabel(action))}</li>`).join("")||"<li>Нет действий</li>"}</ol>`;
  const actions=[];
  if(currentUser.role!=="observer") actions.push(`<button type="button" class="create-scenario-button" data-detail-run="${scenario.id}">▶ Запустить</button>`);
  actions.push(`<button type="button" class="scenario-secondary-button" data-detail-history="${scenario.id}">История</button>`);
  if(canManageScenario(scenario)) {
    actions.push(`<button type="button" class="scenario-secondary-button" data-detail-edit="${scenario.id}">Изменить</button>`);
    actions.push(`<button type="button" class="scenario-danger-button" data-detail-delete="${scenario.id}">Удалить</button>`);
  }
  $("#scenarioDetailsActions").innerHTML=actions.join("");
  $("#scenarioDetailsDialog").showModal();
}
async function openExecutionHistory(scenarioId) {
  $("#executionHistoryContent").innerHTML='<p class="empty">Загружаем историю…</p>';
  $("#executionHistoryDialog").showModal();
  try {
    const query=scenarioId?`?scenarioId=${scenarioId}`:"";
    const {executions}=await api(`/api/scenario-executions${query}`);
    $("#executionHistoryContent").innerHTML=executions.length?executions.map(execution=>`
      <article class="execution-row">
        <div><b>${escapeHtml(execution.scenario_name)}</b><p>${escapeHtml(formatDate(execution.started_at))} · ${escapeHtml(triggerReasonLabel(execution.trigger_reason))}</p></div>
        <span class="execution-status ${escapeHtml(execution.status)}">${({completed:"Выполнен",running:"Выполняется",error:"Ошибка",cancelled:"Отменён"})[execution.status]||execution.status}</span>
        <button type="button" class="scenario-secondary-button" data-execution-details="${execution.id}">Подробности</button>
      </article>`).join(""):'<p class="empty">Запусков пока нет.</p>';
  } catch(error) {
    $("#executionHistoryContent").innerHTML=`<p class="empty">${escapeHtml(error.message)}</p>`;
  }
}
async function openExecutionDetails(id) {
  $("#executionDetailContent").innerHTML='<p class="empty">Загружаем подробности…</p>';
  $("#executionDetailDialog").showModal();
  try {
    const {execution}=await api(`/api/scenario-executions/${id}`);
    const status=({completed:"Выполнен",running:"Выполняется",error:"Ошибка",cancelled:"Отменён"})[execution.status]||execution.status;
    const canCancel=execution.status==="running"&&(currentUser.role==="admin"||Number(execution.owner_user_id)===Number(currentUser.id)||Number(execution.triggered_by)===Number(currentUser.id));
    $("#executionDetailContent").innerHTML=`
      <div class="scenario-detail-facts"><span>${escapeHtml(execution.scenario_name)}</span><span>${status}</span><span>${escapeHtml(triggerReasonLabel(execution.trigger_reason))}</span><span>${escapeHtml(formatDate(execution.started_at))}</span></div>
      ${execution.error_message?`<p class="execution-error">${escapeHtml(execution.error_message)}</p>`:""}
      <h4>Сработавшие условия</h4><ul class="scenario-detail-list">${(execution.matched_conditions||[]).map(condition=>`<li>${escapeHtml(conditionLabel(condition))}</li>`).join("")||"<li>Условия не указаны</li>"}</ul>
      <h4>Шаги выполнения</h4><ol class="scenario-detail-list">${(execution.steps||[]).map(step=>`<li class="execution-step"><span>${escapeHtml(executionActionLabel(step))}</span><span class="execution-status ${escapeHtml(step.status)}">${({completed:"Готово",running:"Выполняется",error:"Ошибка",cancelled:"Отменён"})[step.status]||step.status}</span>${step.error_message?`<small>${escapeHtml(step.error_message)}</small>`:""}${step.result?`<small>${escapeHtml(JSON.stringify(step.result))}</small>`:""}</li>`).join("")||"<li>Шаги ещё не записаны.</li>"}</ol>
      ${canCancel?`<button type="button" class="scenario-danger-button" data-cancel-execution="${execution.id}">Отменить выполнение</button>`:""}`;
  } catch(error) {
    $("#executionDetailContent").innerHTML=`<p class="empty">${escapeHtml(error.message)}</p>`;
  }
}
async function openActivityDetails(id) {
  if(!id) return;
  $("#activityDetailContent").innerHTML='<p class="empty">Загружаем событие…</p>';
  $("#activityDetailDialog").showModal();
  try {
    const {event}=await api(`/api/activity/${id}`);
    const scenario=event.scenario_id?dashboard.scenarios.find(item=>item.id===event.scenario_id):null;
    $("#activityDetailContent").innerHTML=`
      <p class="scenario-detail-description">${escapeHtml(event.message)}</p>
      <div class="scenario-detail-facts"><span>${escapeHtml(eventTypeLabel(event.event_type))}</span><span>${escapeHtml(formatDate(event.created_at))}</span>${scenario?`<span>${escapeHtml(scenario.name)}</span>`:""}</div>
      <h4>Подробности</h4><pre class="activity-detail-json">${escapeHtml(JSON.stringify(event.details,null,2))}</pre>`;
  } catch(error) {
    $("#activityDetailContent").innerHTML=`<p class="empty">${escapeHtml(error.message)}</p>`;
  }
}
$("#createScenarioBtn").addEventListener("click",()=>openScenarioEditor());
$("#editSelectedScenario").addEventListener("click",()=>{
  const scenario=dashboard.scenarios.find(item=>item.id===Number(selectedScenarioId));
  if(scenario&&canManageScenario(scenario)) openScenarioEditor(scenario);
});
$("#closeScenarioDialog").addEventListener("click",()=>$("#scenarioDialog").close());
$("#cancelScenarioDialog").addEventListener("click",()=>$("#scenarioDialog").close());
$("#scenarioForm").addEventListener("submit",saveScenario);
$("#scenarioForm").elements.icon.addEventListener("change",updateScenarioIconPreview);
$("#confirmDialogClose").addEventListener("click",()=>finishConfirmModal(false));
$("#confirmDialogCancel").addEventListener("click",()=>finishConfirmModal(false));
$("#confirmDialogConfirm").addEventListener("click",()=>finishConfirmModal(true));
$("#confirmDialog").addEventListener("cancel",event=>{
  event.preventDefault();
  finishConfirmModal(false);
});
$("#scenarioSearch").addEventListener("input",renderScenarioCards);
$("#scenarioStatusFilter").addEventListener("change",renderScenarioCards);
$("#addConditionRow").addEventListener("click",()=>{
  editorConditions=readConditionRows();
  if(editorConditions.length>=10) return toast("Можно добавить не более 10 условий.");
  editorConditions.push({type:"manual"});
  renderConditionEditor();
});
$("#addActionRow").addEventListener("click",()=>{
  editorActions=readActionRows();
  if(editorActions.length>=20) return toast("Можно добавить не более 20 действий.");
  editorActions.push({type:"notify",message:""});
  renderActionEditor();
});
$("#conditionsEditor").addEventListener("change",event=>{
  if(event.target.matches('[data-field="type"]')) {
    editorConditions=readConditionRows();
    const row=event.target.closest("[data-condition-row]");
    const index=[...$("#conditionsEditor").children].indexOf(row);
    editorConditions[index]={type:event.target.value};
    renderConditionEditor();
  }
});
$("#actionsEditor").addEventListener("change",event=>{
  if(event.target.matches('[data-field="type"]')) {
    editorActions=readActionRows();
    const row=event.target.closest("[data-action-row]");
    const index=[...$("#actionsEditor").children].indexOf(row);
    const type=event.target.value;
    editorActions[index]={type,...(type==="notify"?{message:""}:{})};
    renderActionEditor();
  } else if(event.target.matches('[data-field="deviceId"]')) {
    const row=event.target.closest("[data-action-row]");
    if(row?.querySelector('[data-field="type"]')?.value==="cleaner_start") {
      editorActions=readActionRows();
      const index=[...$("#actionsEditor").children].indexOf(row);
      editorActions[index].route="";
      renderActionEditor();
    }
  }
});
$("#conditionsEditor").addEventListener("click",event=>{
  const button=event.target.closest("[data-remove-condition]");
  if(!button) return;
  editorConditions=readConditionRows();
  editorConditions.splice(Number(button.dataset.removeCondition),1);
  renderConditionEditor();
});
$("#actionsEditor").addEventListener("click",event=>{
  const button=event.target.closest("[data-remove-action]");
  if(!button) return;
  editorActions=readActionRows();
  editorActions.splice(Number(button.dataset.removeAction),1);
  renderActionEditor();
});
$("#scenarioGrid").addEventListener("click",async event=>{
  const run=event.target.closest("[data-run]");
  if(run) return runScenario(Number(run.dataset.run));
  const toggle=event.target.closest("[data-scenario-toggle]");
  if(toggle) {
    const scenario=dashboard.scenarios.find(item=>item.id===Number(toggle.dataset.scenarioToggle));
    if(!scenario) return toast("Сценарий не найден.");
    try {
      await api(`/api/scenarios/${scenario.id}`,{method:"PATCH",body:JSON.stringify({active:Number(scenario.active)===0?1:0})});
      await loadDashboard();
      toast(Number(scenario.active)===0?"Сценарий включён.":"Сценарий выключен.");
    } catch(error) { toast(error.message); }
    return;
  }
  const details=event.target.closest("[data-scenario-details]");
  if(details) {
    const scenario=selectScenario(Number(details.dataset.scenarioDetails));
    if(scenario) openScenarioDetails(scenario);
    return;
  }
  const card=event.target.closest("[data-select-scenario]");
  if(card&&!event.target.closest("button,a,input,select,textarea")) selectScenario(Number(card.dataset.selectScenario),true);
});
$("#scenarioGrid").addEventListener("keydown",event=>{
  if(event.key!=="Enter"&&event.key!==" ") return;
  const card=event.target.closest("[data-select-scenario]");
  if(!card||event.target!==card) return;
  event.preventDefault();
  selectScenario(Number(card.dataset.selectScenario),true);
});
$("#scenarioDetailsActions").addEventListener("click",async event=>{
  const run=event.target.closest("[data-detail-run]");
  if(run) { $("#scenarioDetailsDialog").close(); return runScenario(Number(run.dataset.detailRun)); }
  const history=event.target.closest("[data-detail-history]");
  if(history) return openExecutionHistory(Number(history.dataset.detailHistory));
  const edit=event.target.closest("[data-detail-edit]");
  if(edit) {
    const scenario=dashboard.scenarios.find(item=>item.id===Number(edit.dataset.detailEdit));
    $("#scenarioDetailsDialog").close();
    if(scenario) openScenarioEditor(scenario);
    return;
  }
  const remove=event.target.closest("[data-detail-delete]");
  if(remove) {
    const id=Number(remove.dataset.detailDelete), scenario=dashboard.scenarios.find(item=>item.id===id);
    if(!scenario||!await confirmModal({
      title:"Удалить сценарий?",
      message:`Сценарий «${scenario.name}» будет удалён. История его запусков сохранится.`,
      confirmLabel:"Удалить сценарий"
    })) return;
    try {
      await api(`/api/scenarios/${id}`,{method:"DELETE",body:"{}"});
      $("#scenarioDetailsDialog").close();
      await loadDashboard();
      toast("Сценарий удалён.");
    } catch(error) { toast(error.message); }
  }
});
$("#executionHistoryContent").addEventListener("click",event=>{
  const button=event.target.closest("[data-execution-details]");
  if(button) openExecutionDetails(Number(button.dataset.executionDetails));
});
$("#executionDetailContent").addEventListener("click",async event=>{
  const button=event.target.closest("[data-cancel-execution]");
  if(!button) return;
  try {
    await api(`/api/scenario-executions/${button.dataset.cancelExecution}/cancel`,{method:"POST",body:"{}"});
    await openExecutionDetails(Number(button.dataset.cancelExecution));
    toast("Отмена запрошена.");
  } catch(error) { toast(error.message); }
});
["homeActivity","allActivity"].forEach(id=>$("#"+id).addEventListener("click",event=>{
  const row=event.target.closest("[data-activity-id]");
  if(row) openActivityDetails(Number(row.dataset.activityId));
}));
$$("[data-close-dialog]").forEach(button=>button.addEventListener("click",()=>$("#"+button.dataset.closeDialog).close()));
function bindDeviceToggle(b) {
  b.addEventListener("click",async()=>{
    const id=Number(b.dataset.toggle),d=dashboard.devices.find(x=>x.id===id);
    try { await api(`/api/devices/${id}`,{method:"PATCH",body:JSON.stringify({status:d.status?0:1})}); await loadDashboard(); toast("Состояние устройства изменено."); }
    catch(e){toast(e.message);}
  });
}
function openDeviceDialog() {
  if(currentUser.role==="observer") return;
  $("#deviceForm").reset();
  updateCustomDeviceRoom();
  $("#deviceFormMessage").textContent="";
  $("#deviceDialog").showModal();
}
function updateCustomDeviceRoom() {
  const custom=$("#deviceRoomSelect").value==="custom";
  $("#customDeviceRoomWrap").classList.toggle("hidden",!custom);
  $("#customDeviceRoom").required=custom;
  if(!custom) $("#customDeviceRoom").value="";
}
$("#addDeviceBtn").addEventListener("click",openDeviceDialog);
$("#homeAddDeviceBtn").addEventListener("click",openDeviceDialog);
$("#homeDevices").addEventListener("click",event=>{
  if(event.target.closest("[data-open-device-dialog]")) openDeviceDialog();
});
$("#closeDeviceDialog").addEventListener("click",()=>$("#deviceDialog").close());
$("#cancelDeviceDialog").addEventListener("click",()=>$("#deviceDialog").close());
$("#deviceRoomSelect").addEventListener("change",updateCustomDeviceRoom);
$("#deviceForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const form=new FormData(event.currentTarget);
  const submitButton=$("#deviceForm button[type=submit]");
  submitButton.disabled=true;
  try {
    const {device}=await api("/api/devices",{method:"POST",body:JSON.stringify({
      name:form.get("name"),type:form.get("type"),
      room:form.get("room")==="custom"?form.get("customRoom"):form.get("room")
    })});
    selectedDeviceId=device.id;
    activeCategory="all";
    $("#deviceDialog").close();
    await loadDashboard();
    navigate("devices");
    toast("Устройство добавлено.");
  } catch(error) { $("#deviceFormMessage").textContent=error.message; }
  finally { submitButton.disabled=false; }
});
$$("[data-category]").forEach(b=>b.addEventListener("click",()=>{activeCategory=b.dataset.category;renderDeviceCatalog();bindCatalogActions();}));
async function loadDashboard() {
  if(dashboardLoadPromise) return dashboardLoadPromise;
  dashboardLoadPromise=api("/api/dashboard").then(data=>{
    dashboard=data;
    dashboardUpdatedAt=new Date();
    render();
  }).finally(()=>{dashboardLoadPromise=null;});
  return dashboardLoadPromise;
}
function scheduleDashboardRefresh(activityId) {
  if(Number.isSafeInteger(activityId)) {
    const latestActivityId=Math.max(0,...(dashboard.activity||[]).map(item=>Number(item.id)||0));
    if(activityId<=latestActivityId) return;
  }
  dashboardRefreshPending=true;
  if(dashboardRefreshTimer!==null||dashboardRefreshInFlight) return;
  dashboardRefreshTimer=window.setTimeout(async()=>{
    dashboardRefreshTimer=null;
    if(!dashboardRefreshPending) return;
    dashboardRefreshPending=false;
    dashboardRefreshInFlight=true;
    try {
      await loadDashboard();
    } catch(error) {
      console.error("Не удалось обновить состояние дома:",error);
    } finally {
      dashboardRefreshInFlight=false;
      if(dashboardRefreshPending) scheduleDashboardRefresh();
    }
  },150);
}
async function loadHomes() {
  const {homes}=await api("/api/homes");
  if(!Array.isArray(homes)) throw new Error("Сервер не вернул список домов. Перезапустите актуальную версию приложения.");
  const selector=$("#homeSwitcher");
  selector.innerHTML=homes.map(home=>
    `<option value="${home.id}" ${home.active?"selected":""}>${escapeHtml(home.name)}${home.isOwner?" · мой дом":""}</option>`
  ).join("");
  $("#homeSwitcherWrap").classList.toggle("hidden",homes.length<2);
}
$("#homeSwitcher").addEventListener("change",async()=>{
  $("#appView").classList.add("hidden");
  try {
    const {user}=await api("/api/homes/active",{
      method:"POST",body:JSON.stringify({homeId:Number($("#homeSwitcher").value)})
    });
    currentUser=user;
    dashboard=emptyDashboard();
    dashboardUpdatedAt=null;
    render();
    await loadHomes();
    await loadDashboard();
    showApp();
    toast(`Открыт дом «${user.homeName}».`);
  } catch(error) {
    if(currentUser) showApp();
    toast(error.message);
    if(currentUser) await loadHomes();
  }
});
async function loadVkStatus() {
  try {
    const status=await api("/api/vk/link-status");
    const message=$("#vkLinkStatus");
    const create=$("#createVkLinkCode");
    const unlink=$("#unlinkVkAccount");
    create.disabled=!status.configured||status.linked;
    unlink.classList.toggle("hidden",!status.linked);
    message.textContent=!status.configured
      ?"VK-интеграция не настроена сервером."
      :status.linked
        ?"Аккаунт VK привязан и синхронизирован."
        :"Аккаунт VK не привязан.";
    if(status.linked) $("#vkLinkCode").textContent="";
  } catch(error) {
    $("#vkLinkStatus").textContent=error.message;
    $("#createVkLinkCode").disabled=true;
  }
}
function connectDashboardEvents() {
  if(dashboardEvents) dashboardEvents.close();
  dashboardEvents=new EventSource("/api/events");
  dashboardEvents.addEventListener("dashboard.updated",event=>{
    const update=JSON.parse(event.data);
    scheduleDashboardRefresh(Number.isSafeInteger(update.activityId)?update.activityId:null);
  });
}
$("#createVkLinkCode").addEventListener("click",async()=>{
  const button=$("#createVkLinkCode");
  button.disabled=true;
  try {
    const {code,expiresAt}=await api("/api/vk/link-code",{method:"POST",body:"{}"});
    $("#vkLinkCode").textContent=`Откройте сообщения сообщества в VK и отправьте «привязать ${code}». Код действует до ${new Date(expiresAt).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"})}.`;
    button.disabled=false;
  } catch(error) {
    toast(error.message);
    button.disabled=false;
  }
});
$("#unlinkVkAccount").addEventListener("click",async()=>{
  if(!await confirmModal({
    title:"Отвязать VK?",
    message:"VK-аккаунт больше не сможет управлять этим домом.",
    confirmLabel:"Отвязать"
  })) return;
  try {
    await api("/api/vk/link",{method:"DELETE",body:"{}"});
    $("#vkLinkCode").textContent="";
    await loadVkStatus();
    toast("VK-аккаунт отвязан.");
  } catch(error) { toast(error.message); }
});
async function loadUsers() {
  try {
    const {users}=await api("/api/users");
    $("#usersList").innerHTML=users.map(u=>{
      let access;
      if(u.is_owner) {
        access='<span class="user-owner-label">Владелец дома</span>';
      } else if(u.role==="admin"&&!currentUser.isHomeOwner) {
        access='<span class="user-owner-label">Администратор</span>';
      } else {
        const removeButton=u.id===currentUser.id||u.is_owner
          ?""
          :`<button type="button" data-remove-member="${u.id}">Удалить доступ</button>`;
        const roleOptions=u.role==="admin"
          ?'<option value="" selected disabled>Изменить роль</option><option value="user">Пользователь</option><option value="observer">Наблюдатель</option>'
          :`<option value="user" ${u.role==="user"?"selected":""}>Пользователь</option><option value="observer" ${u.role==="observer"?"selected":""}>Наблюдатель</option>`;
        const currentRole=u.role==="admin"?'<span class="user-owner-label">Администратор</span>':"";
        access=`<div class="user-row-actions">${currentRole}<select data-role="${u.id}" ${u.id===currentUser.id?"disabled":""}>${roleOptions}</select>${removeButton}</div>`;
      }
      return `<div class="user-row"><span class="user-avatar">${escapeHtml(u.name.charAt(0).toUpperCase())}</span><div><b>${escapeHtml(u.name)}</b><small>${escapeHtml(u.email)}</small></div>${access}</div>`;
    }).join("");
    $$("[data-role]").forEach(select=>select.addEventListener("change",async()=>{
      try {
        await api(`/api/users/${select.dataset.role}/role`,{method:"PATCH",body:JSON.stringify({role:select.value})});
        toast("Роль пользователя обновлена.");
        await loadUsers();
      } catch(error) {
        toast(error.message);
        await loadUsers();
      }
    }));
    $$("[data-remove-member]").forEach(button=>button.addEventListener("click",async()=>{
      const member=users.find(user=>user.id===Number(button.dataset.removeMember));
      if(!member||!await confirmModal({
        title:"Удалить участника?",
        message:`«${member.name}» потеряет доступ к этому дому, но его личный дом и аккаунт останутся.`,
        confirmLabel:"Удалить доступ"
      })) return;
      try {
        await api(`/api/homes/members/${member.id}`,{method:"DELETE",body:"{}"});
        toast("Доступ к дому удалён.");
        await loadUsers();
      } catch(error) { toast(error.message); }
    }));
  } catch(e){toast(e.message);}
}
$("#homeInviteForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const button=event.currentTarget.querySelector("button[type=submit]");
  button.disabled=true;
  try {
    const invitation=await api("/api/home-invitations",{
      method:"POST",body:JSON.stringify({role:$("#homeInviteRole").value})
    });
    const link=new URL(window.location.pathname,window.location.origin);
    link.searchParams.set("invite",invitation.token);
    $("#homeInviteLink").value=link.href;
    $("#homeInviteResult").classList.remove("hidden");
    toast("Ссылка создана. Она действует 7 дней.");
  } catch(error) {
    toast(error.message);
  } finally {
    button.disabled=false;
  }
});
$("#copyHomeInvite").addEventListener("click",async()=>{
  const input=$("#homeInviteLink");
  if(!input.value) return;
  try {
    await navigator.clipboard.writeText(input.value);
    toast("Ссылка скопирована.");
  } catch(error) {
    input.focus();
    input.select();
    toast("Выделите ссылку и скопируйте её вручную.");
  }
});
$("#logoutBtn").addEventListener("click",async()=>{
  try {
    await api("/api/logout",{method:"POST",body:"{}"});
    currentUser=null;
    csrfToken="";
    dashboard=emptyDashboard();
    dashboardUpdatedAt=null;
    showAuth();
    setAuthMode("login");
    await refreshToken();
  } catch(error) {
    toast(`Не удалось завершить сеанс: ${error.message}`);
  }
});
async function init() {
  try {
    await refreshToken();
    const {user}=await api("/api/me");
    if(user) await enterApp(user);
  } catch(error) {
    console.error(error);
    if($("#appView").classList.contains("hidden")) $("#authMessage").textContent=error.message;
    else toast(error.message);
  }
}
init();
