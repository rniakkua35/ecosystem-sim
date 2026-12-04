/*
 * 画面の描画と操作。シミュレーション本体は sim.js（window.EcoSim）。
 */
(function () {
  "use strict";

  const { Ecosystem, DEFAULT_PARAMS, HISTORY_LENGTH } = window.EcoSim;
  const $ = (id) => document.getElementById(id);

  const worldCanvas = $("world");
  const worldCtx = worldCanvas.getContext("2d");
  const chartCanvas = $("chart");
  const chartCtx = chartCanvas.getContext("2d");
  const tooltip = $("tooltip");
  const BEST_KEY = "ecosim.bestStreakDays";

  const state = {
    running: true,
    speed: 3, // 1 フレームに進める tick 数
    tool: "rabbit",
    hoverX: null, // グラフ上のマウス（指）の x 座標（px）
    taps: [], // 動物を放した場所。波紋を描くのに使う
    best: loadBest(),
    frame: 0,
  };

  // ---- つまみ ----

  const SLIDERS = {
    grassGrowth: (v) => `1日 ${(v * 1000).toFixed(1)}%`, // 1 tick の量 × 10 tick × 100%
    foxSpeed: (v) => v.toFixed(2),
    foxEndurance: (v) => `${v}日`,
  };

  function currentParams() {
    const params = {};
    for (const key of Object.keys(SLIDERS)) params[key] = Number($(key).value);
    return params;
  }

  for (const [key, format] of Object.entries(SLIDERS)) {
    const input = $(key);
    input.value = DEFAULT_PARAMS[key];
    const show = () => ($(`${key}-out`).textContent = format(Number(input.value)));
    show();
    input.addEventListener("input", () => {
      sim.params[key] = Number(input.value); // 動かしたその場で効かせる
      show();
    });
  }

  const speedInput = $("speed");
  const showSpeed = () => ($("speed-out").textContent = `×${state.speed}`);
  speedInput.addEventListener("input", () => {
    state.speed = Number(speedInput.value);
    showSpeed();
  });
  state.speed = Number(speedInput.value);
  showSpeed();

  let sim = new Ecosystem(currentParams());

  // ---- ボタンとクリック ----

  const toggleButton = $("toggle");
  function setRunning(running) {
    state.running = running;
    toggleButton.textContent = running ? "一時停止" : "再開";
  }
  toggleButton.addEventListener("click", () => setRunning(!state.running));

  $("reset").addEventListener("click", () => {
    sim = new Ecosystem(currentParams());
    $("message").textContent = "";
    setRunning(true);
  });

  for (const radio of document.querySelectorAll('input[name="tool"]')) {
    radio.addEventListener("change", () => (state.tool = radio.value));
  }

  // pointerdown ではなく click で受ける。スマホで草原に指を置いてスクロールしたときは click が来ないので、動物を放さずに済む
  worldCanvas.addEventListener("click", (e) => {
    const rect = worldCanvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * sim.params.width;
    const y = ((e.clientY - rect.top) / rect.height) * sim.params.height;
    if (state.tool === "fox") sim.addAnimals("fox", x, y, 2);
    else sim.addAnimals("rabbit", x, y, 10);
    state.taps.push({ x, y, kind: state.tool, time: performance.now() });
  });

  // ---- 色（style.css の変数を読む） ----

  let colors;
  let grassRamp;

  function hexToRgb(hex) {
    const n = parseInt(hex.replace("#", ""), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const get = (name) => cs.getPropertyValue(name).trim();
    colors = {
      surface: get("--surface"),
      text: get("--text-primary"),
      muted: get("--text-secondary"),
      grid: get("--grid"),
      axis: get("--axis"),
      grass: get("--series-grass"),
      rabbit: get("--series-rabbit"),
      fox: get("--series-fox"),
    };
    // 草の量 0〜1 を 21 段階の色にしておく（土の色 → 草の色）
    const soil = hexToRgb(get("--soil"));
    const full = hexToRgb(get("--grass-full"));
    grassRamp = Array.from({ length: 21 }, (_, i) => soil.map((c, k) => Math.round(c + ((full[k] - c) * i) / 20)));
  }
  readColors();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColors);

  // ---- キャンバスの大きさを表示サイズに合わせる（高解像度の画面でもぼやけないように） ----

  function fitCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr);
    const h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return dpr;
  }

  // ---- 草原を描く ----

  const TAP_RIPPLE_MS = 500;
  const grassCanvas = document.createElement("canvas");
  const grassCtx = grassCanvas.getContext("2d");
  let grassImage = null;

  function drawWorld() {
    fitCanvas(worldCanvas);
    const ctx = worldCtx;
    const { width, height } = sim.params;

    // 草: 1 マス 1 ピクセルの小さな画像を作って引き伸ばす
    if (!grassImage || grassCanvas.width !== sim.cols || grassCanvas.height !== sim.rows) {
      grassCanvas.width = sim.cols;
      grassCanvas.height = sim.rows;
      grassImage = grassCtx.createImageData(sim.cols, sim.rows);
    }
    const data = grassImage.data;
    for (let i = 0; i < sim.grass.length; i++) {
      const c = grassRamp[Math.round(sim.grass[i] * 20)];
      data[i * 4] = c[0];
      data[i * 4 + 1] = c[1];
      data[i * 4 + 2] = c[2];
      data[i * 4 + 3] = 255;
    }
    grassCtx.putImageData(grassImage, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(grassCanvas, 0, 0, worldCanvas.width, worldCanvas.height);

    // 動物: シミュレーションの座標（800×500）のまま描けるように拡大する
    ctx.setTransform(worldCanvas.width / width, 0, 0, worldCanvas.height / height, 0, 0);
    // スマホのように草原が小さく表示されるときは、ウサギの半径が画面上で 2.5px を下回らないよう大きめに描く
    const k = Math.max(1, 2.5 / ((3 * worldCanvas.clientWidth) / width));
    ctx.lineWidth = 1.5 * k;
    ctx.strokeStyle = colors.surface; // 重なっても見分けられるよう、縁取りをつける
    ctx.lineJoin = "round";

    // ウサギは丸
    const rr = 3 * k;
    ctx.beginPath();
    for (const r of sim.rabbits) {
      ctx.moveTo(r.x + rr, r.y);
      ctx.arc(r.x, r.y, rr, 0, Math.PI * 2);
    }
    ctx.stroke();
    ctx.fillStyle = colors.rabbit;
    ctx.fill();

    // キツネは進む向きを指す三角
    const tip = 7 * k;
    const back = 5 * k;
    ctx.beginPath();
    for (const f of sim.foxes) {
      const a = f.angle;
      ctx.moveTo(f.x + Math.cos(a) * tip, f.y + Math.sin(a) * tip);
      ctx.lineTo(f.x + Math.cos(a + 2.5) * back, f.y + Math.sin(a + 2.5) * back);
      ctx.lineTo(f.x + Math.cos(a - 2.5) * back, f.y + Math.sin(a - 2.5) * back);
      ctx.closePath();
    }
    ctx.stroke();
    ctx.fillStyle = colors.fox;
    ctx.fill();

    // 動物を放した場所に、広がって消える輪を描く（指で隠れた場所でも、放したことがわかるように）
    const now = performance.now();
    state.taps = state.taps.filter((t) => now - t.time < TAP_RIPPLE_MS);
    ctx.lineWidth = 2 * k;
    for (const t of state.taps) {
      const p = (now - t.time) / TAP_RIPPLE_MS;
      ctx.globalAlpha = 1 - p;
      ctx.strokeStyle = t.kind === "fox" ? colors.fox : colors.rabbit;
      ctx.beginPath();
      ctx.arc(t.x, t.y, (8 + 24 * p) * k, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // ---- 推移のグラフ（3 段の小さな折れ線。縦軸はそれぞれ別） ----

  const SERIES = [
    { key: "grass", label: "草の量", unit: "%", color: () => colors.grass, max: 100, format: (v) => `${Math.round(v)}%` },
    { key: "rabbits", label: "ウサギ", unit: "匹", color: () => colors.rabbit, format: (v) => `${v}匹` },
    { key: "foxes", label: "キツネ", unit: "匹", color: () => colors.fox, format: (v) => `${v}匹` },
  ];
  const CHART = { left: 44, right: 64, top: 4, title: 24, panel: 60, gap: 12, axis: 22 };

  // 最大値をきりのよい数（1・1.5・2・2.5・3・4・5・6・8 × 10^n）に切り上げる
  function niceMax(v) {
    if (v <= 10) return 10;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }

  function chartLayout() {
    const w = chartCanvas.clientWidth;
    const plotW = Math.max(10, w - CHART.left - CHART.right);
    const panels = SERIES.map((s, i) => {
      const titleY = CHART.top + i * (CHART.title + CHART.panel + CHART.gap);
      return { s, titleY, top: titleY + CHART.title, bottom: titleY + CHART.title + CHART.panel };
    });
    return { w, plotW, panels };
  }

  function hoverIndex(layout, history) {
    if (state.hoverX === null || history.length === 0) return null;
    const i = Math.round(((state.hoverX - CHART.left) / layout.plotW) * (HISTORY_LENGTH - 1));
    return Math.max(0, Math.min(history.length - 1, i));
  }

  function drawChart() {
    const dpr = fitCanvas(chartCanvas);
    const ctx = chartCtx;
    const history = sim.history;
    const layout = chartLayout();
    const { plotW, panels } = layout;
    const x = (i) => CHART.left + (i / (HISTORY_LENGTH - 1)) * plotW;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, layout.w, chartCanvas.clientHeight);
    ctx.font = "12px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.textBaseline = "middle";

    const hi = hoverIndex(layout, history);

    for (const p of panels) {
      const { s } = p;
      const values = history.map((h) => h[s.key]);
      const max = s.max ?? niceMax(Math.max(0, ...values));
      const y = (v) => p.bottom - (v / max) * (p.bottom - p.top);

      // 見出しと縦軸の目盛り
      ctx.fillStyle = colors.muted;
      ctx.textAlign = "left";
      ctx.fillText(`${s.label}（${s.unit}）`, 0, p.titleY + CHART.title / 2 - 2);
      ctx.textAlign = "right";
      ctx.fillText(String(max), CHART.left - 8, p.top);
      ctx.fillText("0", CHART.left - 8, p.bottom);

      // 上端の補助線と下端の軸線
      ctx.lineWidth = 1;
      ctx.strokeStyle = colors.grid;
      ctx.beginPath();
      ctx.moveTo(CHART.left, Math.round(p.top) + 0.5);
      ctx.lineTo(CHART.left + plotW, Math.round(p.top) + 0.5);
      ctx.stroke();
      ctx.strokeStyle = colors.axis;
      ctx.beginPath();
      ctx.moveTo(CHART.left, Math.round(p.bottom) + 0.5);
      ctx.lineTo(CHART.left + plotW, Math.round(p.bottom) + 0.5);
      ctx.stroke();

      if (values.length === 0) continue;

      // 折れ線
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.strokeStyle = s.color();
      ctx.beginPath();
      values.forEach((v, i) => (i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v))));
      ctx.stroke();

      // 最新の値: 線の先端に点、右に数値
      const last = values.length - 1;
      drawDot(ctx, x(last), y(values[last]), s.color());
      ctx.fillStyle = colors.text;
      ctx.textAlign = "left";
      ctx.fillText(s.format(values[last]), CHART.left + plotW + 10, y(values[last]));

      if (hi !== null) drawDot(ctx, x(hi), y(values[hi]), s.color());
    }

    // 横軸: 100 日ごとの目盛り
    const axisY = panels[panels.length - 1].bottom + CHART.axis / 2 + 2;
    ctx.fillStyle = colors.muted;
    ctx.textAlign = "center";
    if (history.length > 0) {
      const d0 = history[0].day;
      for (let d = Math.ceil(d0 / 100) * 100; d <= d0 + HISTORY_LENGTH - 1; d += 100) {
        ctx.fillText(`${d}日`, x(d - d0), axisY);
      }
    }

    // マウスを乗せた日の縦線と吹き出し
    if (hi !== null) {
      ctx.strokeStyle = colors.muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x(hi)) + 0.5, panels[0].top);
      ctx.lineTo(Math.round(x(hi)) + 0.5, panels[panels.length - 1].bottom);
      ctx.stroke();
      showTooltip(history[hi], x(hi), layout.w);
    } else {
      tooltip.hidden = true;
    }
  }

  function drawDot(ctx, cx, cy, color) {
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = colors.surface;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fill();
  }

  function showTooltip(h, px, width) {
    tooltip.innerHTML =
      `<div class="day">${h.day}日目</div>` +
      SERIES.map(
        (s) => `<div class="row"><span class="swatch swatch-${s.key === "grass" ? "grass" : s.key === "rabbits" ? "rabbit" : "fox"}"></span>${s.label} ${s.format(h[s.key])}</div>`
      ).join("");
    tooltip.hidden = false;
    // 縦線の右に出し、はみ出すなら左に出す
    const tw = tooltip.offsetWidth;
    const left = px + 12 + tw > width ? px - 12 - tw : px + 12;
    tooltip.style.transform = `translate(${Math.round(left)}px, 24px)`;
  }

  // マウスは乗せている間だけ吹き出しを出す。指はタップ（または横になぞる）した位置に出したままにし、ほかの場所に触れたら消す
  const setHover = (e) => (state.hoverX = e.clientX - chartCanvas.getBoundingClientRect().left);
  chartCanvas.addEventListener("pointerdown", setHover);
  chartCanvas.addEventListener("pointermove", setHover);
  chartCanvas.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") state.hoverX = null;
  });
  chartCanvas.addEventListener("pointercancel", () => (state.hoverX = null)); // 縦にスクロールしたとき
  document.addEventListener("pointerdown", (e) => {
    if (e.target !== chartCanvas) state.hoverX = null;
  });

  // ---- 数値の行と表 ----

  function updateStats() {
    $("stat-day").textContent = sim.day;
    $("stat-streak").textContent = sim.streakDays;
    $("stat-best").textContent = state.best;
    $("stat-grass").textContent = Math.round(sim.grassPercent());
    $("stat-rabbits").textContent = sim.rabbits.length;
    $("stat-foxes").textContent = sim.foxes.length;
  }

  function updateTable() {
    const rows = sim.history.filter((h) => h.day % 50 === 0).slice(-12).reverse();
    $("table-body").innerHTML = rows
      .map((h) => `<tr><td>${h.day}</td><td>${Math.round(h.grass)}</td><td>${h.rabbits}</td><td>${h.foxes}</td></tr>`)
      .join("");
  }
  $("table-details").addEventListener("toggle", updateTable);

  // ---- 記録 ----

  function loadBest() {
    try {
      return Number(localStorage.getItem(BEST_KEY)) || 0;
    } catch {
      return 0;
    }
  }

  function saveBest() {
    try {
      localStorage.setItem(BEST_KEY, String(state.best));
    } catch {
      // 保存できない環境では記録を残さない
    }
  }

  function handleEvents() {
    for (const ev of sim.events.splice(0)) {
      const fox = ev.type === "foxesExtinct";
      const otherAlive = fox ? sim.rabbits.length > 0 : sim.foxes.length > 0;
      let text;
      if (!otherAlive) text = `${fox ? "キツネ" : "ウサギ"}も絶滅し、草だけが残りました。リセットして挑戦し直しましょう。`;
      else if (fox) text = "キツネが絶滅しました。天敵のいないウサギは草を食べ尽くすまで増えます。草原をクリック（タップ）してキツネを放せます。";
      else text = "ウサギが絶滅しました。エサを失ったキツネもやがて飢えます。草原をクリック（タップ）してウサギを放せます。";
      $("message").textContent = `${ev.day}日目: ${text}`;
    }
    if (sim.streakDays > state.best) {
      state.best = sim.streakDays;
      if (state.frame % 30 === 0) saveBest();
    }
  }
  window.addEventListener("pagehide", saveBest);

  // ---- メインループ ----

  function frame() {
    if (state.running) {
      for (let i = 0; i < state.speed; i++) sim.step();
    }
    handleEvents();
    drawWorld();
    drawChart();
    updateStats();
    if ($("table-details").open && state.frame % 30 === 0) updateTable();
    state.frame++;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
