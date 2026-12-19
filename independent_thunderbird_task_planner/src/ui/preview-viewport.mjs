const preferenceKey = "task-planner.preview-viewport";
const minimumHeight = 144;

function readPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey));
    return {
      height: Number.isFinite(saved?.height) && saved.height >= minimumHeight ? saved.height : null,
      positions: new Map((Array.isArray(saved?.positions) ? saved.positions : [])
        .filter(entry => Array.isArray(entry) && /^\d{4}-\d{2}-\d{2}$/.test(entry[0]) &&
          Number.isFinite(entry[1]) && entry[1] >= 0 && entry[1] <= 1560).slice(-31)),
    };
  } catch {
    return { height: null, positions: new Map() };
  }
}

export function connectPreviewViewport(pane, handle, expand, grid) {
  const preferences = readPreferences();
  const zoom = document.getElementById("hourZoom");
  const key = "task-planner.hourZoom";
  try { zoom.value = localStorage.getItem(key) || "0"; } catch {}
  if (!zoom.value) zoom.value = "0";
  zoom.onchange = () => {
    describeSize();
    try { localStorage.setItem(key, zoom.value); } catch {}
  };
  let hourHeight = 64;
  let day = "";
  let targetKey;
  let observedTop = 0;
  let saveTimer;
  let drag;

  function save() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    try {
      localStorage.setItem(preferenceKey, JSON.stringify({
        height: preferences.height, positions: [...preferences.positions],
      }));
    } catch { /* The preview still works when storage is unavailable. */ }
  }

  function setExpanded(expanded) {
    pane.toggleAttribute("data-expanded", expanded);
    expand.setAttribute("aria-expanded", String(expanded));
    expand.textContent = expanded ? "还原预览" : "放大预览";
  }

  function applyHeight(height) {
    if (height === null) pane.style.removeProperty("--preview-height");
    else pane.style.setProperty("--preview-height", height + "px");
  }

  function maxHeight() {
    return Math.max(minimumHeight, Math.floor(innerHeight * 0.85));
  }

  function describeSize() {
    if (!pane.getClientRects().length) return;
    const value = Math.round(pane.getBoundingClientRect().height);
    const nextHourHeight = Number(zoom.value) || Math.min(224, Math.max(48, value / 4));
    if (nextHourHeight !== hourHeight) {
      const topHour = pane.scrollTop / hourHeight;
      hourHeight = nextHourHeight;
      grid.style.setProperty("--hour-height", hourHeight + "px");
      pane.scrollTop = topHour * hourHeight;
      observedTop = pane.scrollTop;
      grid.dispatchEvent(new Event("scalechange"));
    }
    handle.setAttribute("aria-valuemin", minimumHeight);
    handle.setAttribute("aria-valuemax", maxHeight());
    handle.setAttribute("aria-valuenow", value);
    handle.setAttribute("aria-valuetext", value + " 像素");
  }

  const sizeWithinWindow = value => Math.min(maxHeight(), Math.max(minimumHeight, Math.round(value)));
  grid.style.setProperty("--hour-height", hourHeight + "px");
  applyHeight(preferences.height);
  describeSize();
  new ResizeObserver(describeSize).observe(pane);
  expand.addEventListener("click", () => setExpanded(!pane.hasAttribute("data-expanded")));

  handle.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    drag = { pointer: event.pointerId, startY: event.clientY, startHeight: pane.getBoundingClientRect().height,
      expanded: pane.hasAttribute("data-expanded") };
  });
  handle.addEventListener("pointermove", event => {
    if (drag?.pointer !== event.pointerId) return;
    drag.height = sizeWithinWindow(drag.startHeight + event.clientY - drag.startY);
    setExpanded(false);
    applyHeight(drag.height);
  });
  handle.addEventListener("pointerup", event => {
    if (drag?.pointer !== event.pointerId) return;
    if (drag.height !== undefined) {
      preferences.height = drag.height;
      save();
    }
    drag = undefined;
  });
  handle.addEventListener("lostpointercapture", () => {
    if (!drag) return;
    setExpanded(drag.expanded);
    drag = undefined;
    applyHeight(preferences.height);
  });
  handle.addEventListener("keydown", event => {
    const height = pane.getBoundingClientRect().height;
    const step = event.shiftKey ? 64 : 16;
    const sizes = { ArrowUp: height - step, ArrowDown: height + step, Home: minimumHeight, End: maxHeight() };
    if (!Object.hasOwn(sizes, event.key) || drag) return;
    event.preventDefault();
    setExpanded(false);
    preferences.height = sizeWithinWindow(sizes[event.key]);
    applyHeight(preferences.height);
    save();
  });

  function rememberScroll() {
    const top = pane.scrollTop;
    if (!day || !pane.getClientRects().length || top === observedTop) return;
    observedTop = top;
    const positions = preferences.positions;
    positions.delete(day);
    positions.set(day, top / hourHeight * 60);
    if (positions.size > 31) positions.delete(positions.keys().next().value);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 180);
  }
  pane.addEventListener("scroll", rememberScroll);
  window.addEventListener("pagehide", () => {
    rememberScroll();
    if (saveTimer !== undefined) save();
  });

  return {
    get pixelsPerHour() { return hourHeight; },
    layout(nextDay, initialMinute, target) {
      const nextTarget = target?.event.key;
      if (day === nextDay && targetKey === nextTarget) return;
      const navigate = target && (day !== nextDay || nextTarget !== targetKey);
      day = nextDay;
      targetKey = nextTarget;
      const remembered = preferences.positions.get(day);
      const minute = navigate ? target.top - 45 : remembered ?? initialMinute - 45;
      pane.scrollTop = Math.max(0, minute / 60 * hourHeight);
      observedTop = pane.scrollTop;
    },
  };
}
