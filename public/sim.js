/*
 * 生態系シミュレーションの本体。
 * DOM を使わないので、ブラウザでも Node でも動く（Node ではバランス調整のテストに使う）。
 *
 * 草: マス目ごとに量（0〜1）を持ち、毎 tick 少しずつ伸びる
 * ウサギ: 草を食べてエネルギーを得る。キツネが近いと逃げる
 * キツネ: ウサギを追いかけて食べる
 * どちらもエネルギーが尽きるか寿命が来ると死に、エネルギーがたまると子を産む
 */
(function (root) {
  "use strict";

  // シードを渡すと毎回同じ結果になる乱数（mulberry32）
  function createRandom(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 画面のスライダーで変えられる値
  const DEFAULT_PARAMS = {
    width: 800,
    height: 500,
    cellSize: 10,
    initialRabbits: 150,
    initialFoxes: 15,
    grassGrowth: 0.0015, // 草が 1 tick に伸びる量（満タン = 1）。大きいほどエサが豊か
    foxSpeed: 1.85, // キツネがウサギを追う速さ（ウサギの逃げ足は 1.5）
    foxEndurance: 100, // キツネが何も食べずに生きられる日数
  };

  // 固定の値
  const RABBIT = {
    speed: 0.8,
    runSpeed: 1.5, // キツネから逃げるときの速さ
    fear: 40, // キツネに気づく距離（px）
    metabolism: 0.12, // 1 tick に使うエネルギー
    bite: 0.08, // 1 tick に食べる草の量
    foodValue: 12, // 草 1 で得るエネルギー
    maxEnergy: 60,
    breedEnergy: 30, // 子を産むのに必要なエネルギー
    breedChance: 0.02, // 条件を満たしたときに 1 tick で子を産む確率
    matureAge: 150,
    maxAge: 1200,
  };
  const FOX = {
    speed: 1.0,
    vision: 70, // ウサギに気づく距離（px）
    catchRadius: 6,
    foodValue: 20, // ウサギ 1 匹で得るエネルギー
    maxEnergy: 150,
    breedEnergy: 90,
    breedChance: 0.005,
    matureAge: 300,
    maxAge: 2500,
  };
  const LIMIT = { rabbits: 2500, foxes: 500 }; // 増えすぎて重くならないための上限
  const TICKS_PER_DAY = 10;
  const HISTORY_LENGTH = 600; // グラフに残す日数
  const BUCKET = 40; // 近くの動物を探すための区画の大きさ（px）

  class Ecosystem {
    constructor(params = {}, seed) {
      this.params = Object.assign({}, DEFAULT_PARAMS, params);
      this.rng = createRandom(seed ?? Math.floor(Math.random() * 2 ** 32));
      this.reset();
    }

    reset() {
      const p = this.params;
      const rng = this.rng;
      this.cols = Math.floor(p.width / p.cellSize);
      this.rows = Math.floor(p.height / p.cellSize);
      this.grass = new Float32Array(this.cols * this.rows);
      for (let i = 0; i < this.grass.length; i++) this.grass[i] = 0.5 + rng() * 0.5;

      this.rabbits = [];
      this.foxes = [];
      for (let i = 0; i < p.initialRabbits; i++) {
        this.rabbits.push(this.createAnimal(RABBIT, rng() * p.width, rng() * p.height, null));
      }
      for (let i = 0; i < p.initialFoxes; i++) {
        this.foxes.push(this.createAnimal(FOX, rng() * p.width, rng() * p.height, null));
      }

      this.tick = 0;
      this.streakTicks = 0; // ウサギとキツネが両方いる状態が続いている tick 数
      this.history = [];
      this.events = []; // 絶滅などのできごと。画面側が取り出して表示する
      this.record();
    }

    // energy が null なら初期配置（年齢とエネルギーをばらけさせる）
    createAnimal(kind, x, y, energy) {
      const rng = this.rng;
      const initial = energy === null;
      return {
        x,
        y,
        angle: rng() * Math.PI * 2,
        energy: initial ? kind.breedEnergy * (0.5 + rng() * 0.5) : energy,
        age: initial ? Math.floor(rng() * kind.matureAge * 2) : 0,
        maxAge: kind.maxAge * (0.8 + rng() * 0.4),
        alive: true,
      };
    }

    // クリックで動物を放す
    addAnimals(type, x, y, count) {
      const list = type === "fox" ? this.foxes : this.rabbits;
      const kind = type === "fox" ? FOX : RABBIT;
      const max = type === "fox" ? LIMIT.foxes : LIMIT.rabbits;
      for (let i = 0; i < count && list.length < max; i++) {
        const a = this.createAnimal(kind, this.clampX(x + (this.rng() - 0.5) * 20), this.clampY(y + (this.rng() - 0.5) * 20), null);
        a.age = kind.matureAge; // すぐ子を産めるように大人で放す
        list.push(a);
      }
    }

    step() {
      const p = this.params;
      const rng = this.rng;
      const grass = this.grass;
      const before = { rabbits: this.rabbits.length, foxes: this.foxes.length };

      // 1. 草が伸びる
      for (let i = 0; i < grass.length; i++) {
        if (grass[i] < 1) grass[i] = Math.min(1, grass[i] + p.grassGrowth);
      }

      // 2. 近くの動物をすばやく探せるよう、区画ごとに分けておく
      const rabbitGrid = this.buildGrid(this.rabbits);
      const foxGrid = this.buildGrid(this.foxes);

      // 3. ウサギ: 逃げる → 草を探す → 食べる → 年をとる → 子を産む
      const newRabbits = [];
      for (const r of this.rabbits) {
        let speed = RABBIT.speed;
        const fox = this.nearest(foxGrid, r.x, r.y, RABBIT.fear);
        if (fox) {
          r.angle = Math.atan2(r.y - fox.y, r.x - fox.x) + (rng() - 0.5) * 0.5;
          speed = RABBIT.runSpeed;
        } else if (grass[this.cellIndex(r.x, r.y)] < 0.3 && r.energy < RABBIT.breedEnergy) {
          const target = this.greenestNeighbor(r.x, r.y);
          if (target) r.angle = Math.atan2(target.y - r.y, target.x - r.x) + (rng() - 0.5) * 0.4;
        } else {
          r.angle += (rng() - 0.5) * 0.6;
        }
        this.move(r, speed);

        const cell = this.cellIndex(r.x, r.y);
        if (r.energy < RABBIT.maxEnergy) {
          const bite = Math.min(grass[cell], RABBIT.bite);
          grass[cell] -= bite;
          r.energy += bite * RABBIT.foodValue;
        }

        r.energy -= RABBIT.metabolism;
        r.age++;
        if (r.energy <= 0 || r.age > r.maxAge) {
          r.alive = false;
          continue;
        }
        if (
          r.age > RABBIT.matureAge &&
          r.energy > RABBIT.breedEnergy &&
          rng() < RABBIT.breedChance &&
          this.rabbits.length + newRabbits.length < LIMIT.rabbits
        ) {
          r.energy /= 2;
          newRabbits.push(this.createAnimal(RABBIT, r.x, r.y, r.energy));
        }
      }

      // 4. キツネ: ウサギを追う → 捕まえたら食べる → 年をとる → 子を産む
      const newFoxes = [];
      const foxMetabolism = FOX.maxEnergy / (p.foxEndurance * TICKS_PER_DAY); // 満腹から飢え死にまで foxEndurance 日
      for (const f of this.foxes) {
        let speed = FOX.speed;
        const prey = this.nearest(rabbitGrid, f.x, f.y, FOX.vision);
        if (prey) {
          f.angle = Math.atan2(prey.y - f.y, prey.x - f.x);
          speed = p.foxSpeed;
          if (Math.hypot(prey.x - f.x, prey.y - f.y) <= speed + FOX.catchRadius) {
            prey.alive = false;
            f.energy = Math.min(FOX.maxEnergy, f.energy + FOX.foodValue);
            f.x = prey.x;
            f.y = prey.y;
            speed = 0;
          }
        } else {
          f.angle += (rng() - 0.5) * 0.5;
        }
        if (speed > 0) this.move(f, speed);

        f.energy -= foxMetabolism;
        f.age++;
        if (f.energy <= 0 || f.age > f.maxAge) {
          f.alive = false;
          continue;
        }
        if (
          f.age > FOX.matureAge &&
          f.energy > FOX.breedEnergy &&
          rng() < FOX.breedChance &&
          this.foxes.length + newFoxes.length < LIMIT.foxes
        ) {
          f.energy /= 2;
          newFoxes.push(this.createAnimal(FOX, f.x, f.y, f.energy));
        }
      }

      // 5. 死んだものを取り除き、生まれたものを加える
      this.rabbits = this.rabbits.filter((a) => a.alive).concat(newRabbits);
      this.foxes = this.foxes.filter((a) => a.alive).concat(newFoxes);

      // 6. 記録
      this.tick++;
      if (before.rabbits > 0 && this.rabbits.length === 0) this.events.push({ day: this.day, type: "rabbitsExtinct" });
      if (before.foxes > 0 && this.foxes.length === 0) this.events.push({ day: this.day, type: "foxesExtinct" });
      this.streakTicks = this.rabbits.length > 0 && this.foxes.length > 0 ? this.streakTicks + 1 : 0;
      if (this.tick % TICKS_PER_DAY === 0) this.record();
    }

    record() {
      this.history.push({
        day: this.day,
        grass: this.grassPercent(),
        rabbits: this.rabbits.length,
        foxes: this.foxes.length,
      });
      if (this.history.length > HISTORY_LENGTH) this.history.shift();
    }

    get day() {
      return Math.floor(this.tick / TICKS_PER_DAY);
    }

    get streakDays() {
      return Math.floor(this.streakTicks / TICKS_PER_DAY);
    }

    grassPercent() {
      let sum = 0;
      for (let i = 0; i < this.grass.length; i++) sum += this.grass[i];
      return (sum / this.grass.length) * 100;
    }

    // ---- 以下は内部で使う道具 ----

    move(a, speed) {
      const { width, height } = this.params;
      a.x += Math.cos(a.angle) * speed;
      a.y += Math.sin(a.angle) * speed;
      // 壁に当たったら跳ね返る
      if (a.x < 0) {
        a.x = -a.x;
        a.angle = Math.PI - a.angle;
      } else if (a.x >= width) {
        a.x = 2 * width - a.x - 0.001;
        a.angle = Math.PI - a.angle;
      }
      if (a.y < 0) {
        a.y = -a.y;
        a.angle = -a.angle;
      } else if (a.y >= height) {
        a.y = 2 * height - a.y - 0.001;
        a.angle = -a.angle;
      }
    }

    clampX(x) {
      return Math.min(this.params.width - 0.001, Math.max(0, x));
    }

    clampY(y) {
      return Math.min(this.params.height - 0.001, Math.max(0, y));
    }

    cellIndex(x, y) {
      const c = Math.min(this.cols - 1, Math.floor(x / this.params.cellSize));
      const r = Math.min(this.rows - 1, Math.floor(y / this.params.cellSize));
      return r * this.cols + c;
    }

    // 今いるマスと周り 8 マスのうち、草が一番多いマスの中心を返す
    greenestNeighbor(x, y) {
      const size = this.params.cellSize;
      const c0 = Math.min(this.cols - 1, Math.floor(x / size));
      const r0 = Math.min(this.rows - 1, Math.floor(y / size));
      let best = this.grass[r0 * this.cols + c0];
      let target = null;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const c = c0 + dc;
          const r = r0 + dr;
          if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) continue;
          const g = this.grass[r * this.cols + c];
          if (g > best) {
            best = g;
            target = { x: (c + 0.5) * size, y: (r + 0.5) * size };
          }
        }
      }
      return target;
    }

    buildGrid(list) {
      const cols = Math.ceil(this.params.width / BUCKET);
      const rows = Math.ceil(this.params.height / BUCKET);
      const cells = Array.from({ length: cols * rows }, () => []);
      for (const a of list) {
        const c = Math.min(cols - 1, Math.floor(a.x / BUCKET));
        const r = Math.min(rows - 1, Math.floor(a.y / BUCKET));
        cells[r * cols + c].push(a);
      }
      return { cols, rows, cells };
    }

    // 距離 radius 以内で一番近い、生きている動物を返す
    nearest(grid, x, y, radius) {
      const c0 = Math.max(0, Math.floor((x - radius) / BUCKET));
      const c1 = Math.min(grid.cols - 1, Math.floor((x + radius) / BUCKET));
      const r0 = Math.max(0, Math.floor((y - radius) / BUCKET));
      const r1 = Math.min(grid.rows - 1, Math.floor((y + radius) / BUCKET));
      let best = null;
      let bestD2 = radius * radius;
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          for (const a of grid.cells[r * grid.cols + c]) {
            if (!a.alive) continue;
            const dx = a.x - x;
            const dy = a.y - y;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) {
              bestD2 = d2;
              best = a;
            }
          }
        }
      }
      return best;
    }
  }

  const api = { Ecosystem, DEFAULT_PARAMS, RABBIT, FOX, TICKS_PER_DAY, HISTORY_LENGTH };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.EcoSim = api;
})(typeof window !== "undefined" ? window : globalThis);
