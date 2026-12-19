/* =========================================================
   老师模拟战 · 共享游戏引擎 engine.js
   - 浏览器与 Node 通用（UMD）
   - 英雄 / 羁绊 / 商店 / 合成 / 布阵 / 自动战斗模拟
   ========================================================= */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TeacherChess = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------- 基础常量 ----------
  const TICK_MS = 100;
  const FRAME_STEP = 2;
  const MAX_TICKS = 300;          // 单场战斗最多 30 秒
  const MAX_LEVEL = 9;
  const START_LEVEL = 2;
  const START_GOLD = 8;
  const START_HP = 100;
  const BENCH_SIZE = 9;
  // 不设总持有上限，只保留每位老师最多穿戴 2 件
  const MAX_BOOKS = 99;
  const MAX_BOOKS_PER_UNIT = 2;
  // ---------- 对战模式 ----------
  // 正常对战：3 张同名同星合成升星；快速对战：2 张同名同星即可升星
  const MODES = {
    normal: { id: 'normal', name: '正常对战', copiesToUpgrade: 3 },
    quick: { id: 'quick', name: '快速对战', copiesToUpgrade: 2 }
  };
  function normalizeMode(mode) {
    return String(mode == null ? '' : mode).trim().toLowerCase() === 'quick' ? 'quick' : 'normal';
  }
  function getMode(mode) {
    return MODES[normalizeMode(mode)];
  }
  // 接受模式字符串或直接给张数；默认 3 张
  function needCopies(modeOrCopies) {
    if (modeOrCopies === 'quick') return 2;
    if (modeOrCopies === 'normal') return 3;
    const n = Number(modeOrCopies);
    return n === 2 ? 2 : 3;
  }
  const BOARD_ROWS = 4;
  const BOARD_COLS = 7;
  const XP_NEEDED = { 2: 4, 3: 6, 4: 8, 5: 10, 6: 12, 7: 14, 8: 16 };
  // 各等级商店出现 1~5 费老师的概率（每项之和为 1，高费卡只在高等级少量出现）
  const SHOP_ODDS = {
    2: { 1: 0.70, 2: 0.22, 3: 0.08, 4: 0.00, 5: 0.00 },
    3: { 1: 0.60, 2: 0.25, 3: 0.12, 4: 0.03, 5: 0.00 },
    4: { 1: 0.50, 2: 0.30, 3: 0.15, 4: 0.05, 5: 0.00 },
    5: { 1: 0.40, 2: 0.32, 3: 0.19, 4: 0.08, 5: 0.01 },
    6: { 1: 0.32, 2: 0.32, 3: 0.23, 4: 0.11, 5: 0.02 },
    7: { 1: 0.25, 2: 0.30, 3: 0.27, 4: 0.14, 5: 0.04 },
    8: { 1: 0.18, 2: 0.25, 3: 0.28, 4: 0.21, 5: 0.08 },
    9: { 1: 0.15, 2: 0.22, 3: 0.28, 4: 0.24, 5: 0.11 }
  };
  // 每回合基础收入 8 金；2 连胜及以上额外 +2（无利息时合计 10）；不再另设单场胜利 +1
  const WIN_BONUS_GOLD = 0;
  const WIN_STREAK_EXTRA_GOLD = 2;
  const STAR_HP = [1, 1.8, 3.2];
  const STAR_ATK = [1, 1.5, 2.25];
  const STAR_ARMOR_ADD = [0, 6, 14];
  const COLS_ORDER = [3, 2, 4, 1, 5, 0, 6];
  const DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]];

  // ---------- 学科 ----------
  const SUBJECTS = {
    '语文': { key: 'chinese', short: '语', icon: '文', color: '#ff8a72' },
    '数学': { key: 'math', short: '数', icon: '数', color: '#6fa8ff' },
    '英语': { key: 'english', short: '英', icon: '英', color: '#c49bff' },
    '物理': { key: 'physics', short: '物', icon: '物', color: '#4fd8c4' },
    '化学': { key: 'chemistry', short: '化', icon: '化', color: '#b8e04a' },
    '生物': { key: 'biology', short: '生', icon: '生', color: '#4ade80' },
    '管理': { key: 'admin', short: '管', icon: '管', color: '#ffd166' }
  };

  // ---------- 装备：每 3 轮出现一次选择机会，全部免费；每位老师最多穿戴 2 件 ----------
  // 这里的 BOOKS 为固定装备池；动态装备由 getBook('omni:学科') / getBook('sub:班级') 生成。
  const BOOKS = [
    { id: 'wenxin', subject: '语文', name: '墨韵文心录', icon: '墨', cost: 0, desc: '文以载道。穿戴者法术强度 +12%，最终伤害 +3%。', team: { apPct: 12, finalPct: 3 } },
    { id: 'tianyuan', subject: '数学', name: '天元算经', icon: '筹', cost: 0, desc: '以算驭战。穿戴者技能伤害 +10%，受到伤害 -4%。', team: { skillPct: 10, dmgReducePct: 4 } },
    { id: 'wanling', subject: '英语', name: '万国声律志', icon: '律', cost: 0, desc: '声入心通。穿戴者攻击速度 +12%，最终伤害 +3%。', team: { asPct: 12, finalPct: 3 } },
    { id: 'gewu', subject: '物理', name: '格物致知篇', icon: '格', cost: 0, desc: '即物穷理。穿戴者攻击力 +14%，最终伤害 +4%。', team: { atkPct: 14, finalPct: 4 } },
    { id: 'lianhua', subject: '化学', name: '炼化手札', icon: '炼', cost: 0, desc: '变化无穷。穿戴者法术强度 +12%，每秒回复 1.5% 最大生命。', team: { apPct: 12, regenPct: 1.5 } },
    { id: 'shengsheng', subject: '生物', name: '生生不息图', icon: '生', cost: 0, desc: '万物并育。穿戴者最大生命 +12%，每秒回复 1.5% 最大生命。', team: { hpPct: 12, regenPct: 1.5 } },
    { id: 'shikong', subject: '通用', name: '时空逆转书', icon: '逆', cost: 0, desc: '逆转时空。穿戴者首次阵亡时，以 40% 最大生命复活一次。', team: {}, revivePct: 40 }
  ];

  // ---------- 英雄（老师） ----------
  // 数据均为一星；二星/三星按 STAR_HP / STAR_ATK 成长，技能数值见 skill.scale 数组。
  const HEROES = {
    gaoju: {
      id: 'gaoju', name: '高菊', subject: '语文', classes: [13], headTeacher: 13, cost: 2, avatar: '菊',
      tagline: '13班班主任',
      hp: 700, atk: 55, armor: 28, mr: 27, atkInterval: 1.05, range: 2, moveInterval: 0.42, maxMana: 70,
      skill: {
        name: '作文批改', kind: 'single', color: SUBJECTS['语文'].color,
        desc: '对当前目标造成 {dmg} 点魔法伤害，并使其攻击力降低 {pct}%，持续 {dur} 秒。',
        scale: { dmg: [260, 400, 630], pct: [28, 34, 44], dur: [4, 4, 5] }
      }
    },
    gexiaofeng: {
      id: 'gexiaofeng', name: '葛晓峰', subject: '语文', classes: [9, 11], cost: 3, leader: true, avatar: '峰',
      tagline: '语文学科组长 · 9班 · 11班',
      hp: 700, atk: 56, armor: 28, mr: 29, atkInterval: 0.95, range: 2, moveInterval: 0.42, maxMana: 80,
      skill: {
        name: '文言口试', kind: 'multi', color: SUBJECTS['语文'].color,
        desc: '向随机 {hits} 名敌人各抛出一道文言考题，每道造成 {dmg} 点魔法伤害。',
        scale: { hits: [3, 3, 4], dmg: [130, 200, 310] }
      }
    },
    yeqing: {
      id: 'yeqing', name: '叶青', subject: '语文', classes: [4, 10], cost: 1, avatar: '青',
      tagline: '4班 · 10班',
      hp: 590, atk: 48, armor: 22, mr: 25, atkInterval: 0.95, range: 2, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '课堂提问', kind: 'single', color: SUBJECTS['语文'].color,
        desc: '点名当前目标，造成 {dmg} 点魔法伤害并使其走神（沉默，无法释放技能），持续 {dur} 秒。',
        scale: { dmg: [180, 285, 450], dur: [2.5, 3, 3.5] }
      }
    },
    limeng: {
      id: 'limeng', name: '李萌', subject: '语文', classes: [12, 2], headTeacher: 12, cost: 2, avatar: '萌',
      tagline: '12班班主任 · 2班',
      hp: 720, atk: 54, armor: 29, mr: 28, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 90,
      skill: {
        name: '听写风暴', kind: 'aoe', color: SUBJECTS['语文'].color,
        desc: '对目标周围 1 格内的敌人造成 {dmg} 点魔法伤害，并使其攻击速度降低 {asDown}%，持续 {dur} 秒。',
        scale: { dmg: [190, 290, 440], asDown: [28, 33, 38], dur: [4, 4, 5] }
      }
    },
    biandongyan: {
      id: 'biandongyan', name: '边冬燕', subject: '语文', classes: [3, 6], cost: 1, avatar: '燕',
      tagline: '3班 · 6班',
      hp: 620, atk: 45, armor: 24, mr: 25, atkInterval: 1.05, range: 2, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '阅读理解', kind: 'heal', color: SUBJECTS['语文'].color,
        desc: '为生命最低的 2 名友方恢复 {heal} 点生命，并附加 {shield} 点护盾，持续 4 秒。',
        scale: { heal: [110, 175, 280], shield: [70, 110, 170] }
      }
    },
    nanyang: {
      id: 'nanyang', name: '南洋', subject: '语文', classes: [7, 8], cost: 1, avatar: '洋',
      tagline: '7班 · 8班',
      hp: 600, atk: 50, armor: 23, mr: 27, atkInterval: 0.95, range: 2, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '醉花阴', kind: 'single', color: SUBJECTS['语文'].color,
        desc: '吟一句婉约词，对当前目标造成 {dmg} 点魔法伤害，并使其攻击速度降低 {asDown}%，持续 {dur} 秒。',
        scale: { dmg: [190, 290, 450], asDown: [22, 26, 32], dur: [3, 3.5, 4] }
      }
    },
    xuran: {
      id: 'xuran', name: '徐冉', subject: '语文', classes: [1, 5], cost: 1, avatar: '冉',
      tagline: '1班 · 5班',
      hp: 590, atk: 52, armor: 22, mr: 26, atkInterval: 0.92, range: 3, moveInterval: 0.42, maxMana: 70,
      skill: {
        name: '连珠妙语', kind: 'multi', color: SUBJECTS['语文'].color,
        desc: '向最近的 {hits} 名敌人各送上一句妙语，造成 {dmg} 点魔法伤害。',
        scale: { hits: [2, 2, 3], dmg: [125, 195, 305] }
      }
    },
    wangwentao: {
      id: 'wangwentao', name: '王文涛', subject: '数学', classes: [6, 13], headTeacher: 6, cost: 2, avatar: '涛',
      tagline: '6班班主任 · 13班',
      hp: 760, atk: 58, armor: 32, mr: 30, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 85,
      skill: {
        name: '函数轰炸', kind: 'aoe', color: SUBJECTS['数学'].color,
        desc: '以当前目标为中心，对周围 1 格内的敌人造成 {dmg} 点魔法伤害。',
        scale: { dmg: [240, 360, 550] }
      }
    },
    liuzhipeng: {
      id: 'liuzhipeng', name: '刘志鹏', subject: '英语', classes: [12, 13], cost: 1, avatar: '鹏',
      tagline: '12班 · 13班',
      hp: 590, atk: 52, armor: 22, mr: 25, atkInterval: 0.9, range: 3, moveInterval: 0.42, maxMana: 70,
      skill: {
        name: 'humble', kind: 'multi', color: SUBJECTS['英语'].color,
        desc: '对最近的 {hits} 名敌人各造成 {dmg} 点魔法伤害，并使自己攻击速度提升 {asUp}%，持续 {dur} 秒。',
        scale: { hits: [3, 3, 4], dmg: [95, 150, 235], asUp: [30, 35, 40], dur: [4, 4, 5] }
      }
    },
    zouwen: {
      id: 'zouwen', name: '邹闻', subject: '英语', classes: [10, 11], cost: 3, leader: true, avatar: '闻',
      tagline: '英语学科组长 · 11班',
      hp: 730, atk: 60, armor: 30, mr: 31, atkInterval: 0.95, range: 3, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '完形填空', kind: 'multi', color: SUBJECTS['英语'].color,
        desc: '向最近的 {hits} 名敌人各出一道完形填空，造成 {dmg} 点魔法伤害，并削减其 {mana} 点法力值。',
        scale: { hits: [3, 3, 4], dmg: [200, 310, 480], mana: [18, 24, 30] }
      }
    },
    shaoxinning: {
      id: 'shaoxinning', name: '邵欣宁', subject: '生物', classes: [12, 10], cost: 1, avatar: '宁',
      tagline: '12班 · 10班',
      hp: 590, atk: 49, armor: 23, mr: 26, atkInterval: 0.95, range: 3, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '细胞风暴', kind: 'aoe', color: SUBJECTS['生物'].color,
        desc: '对目标周围 1 格内的敌人造成 {dmg} 点魔法伤害，并使其沉默 {dur} 秒。',
        scale: { dmg: [140, 220, 350], dur: [1.2, 1.4, 1.6] }
      }
    },
    huzimo: {
      id: 'huzimo', name: '胡子墨', subject: '数学', classes: [8, 2], headTeacher: 8, cost: 2, avatar: '墨',
      tagline: '8班班主任 · 2班',
      hp: 730, atk: 56, armor: 30, mr: 29, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 80,
      skill: {
        name: '几何证明', kind: 'single', color: SUBJECTS['数学'].color,
        desc: '对当前目标造成 {dmg} 点魔法伤害，并为自己附加 {shield} 点护盾，持续 4 秒。',
        scale: { dmg: [240, 370, 560], shield: [110, 170, 260] }
      }
    },
    tanyong: {
      id: 'tanyong', name: '谭勇', subject: '数学', classes: [10, 12], headTeacher: 10, cost: 2, avatar: '谭',
      tagline: '10班班主任 · 12班',
      hp: 720, atk: 57, armor: 29, mr: 29, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 85,
      skill: {
        name: '极限运算', kind: 'single', color: SUBJECTS['数学'].color,
        desc: '锁定生命值最高的敌人，造成 {dmg} 点魔法伤害，并眩晕其 {dur} 秒。',
        scale: { dmg: [270, 400, 610], dur: [1.3, 1.5, 1.7] }
      }
    },
    fandenglin: {
      id: 'fandenglin', name: '樊登临', subject: '数学', classes: [9, 3], cost: 1, avatar: '樊',
      tagline: '9班 · 3班',
      hp: 600, atk: 51, armor: 23, mr: 27, atkInterval: 0.98, range: 2, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '数形结合', kind: 'multi', color: SUBJECTS['数学'].color,
        desc: '向最近的 {hits} 名敌人各画一条辅助线，造成 {dmg} 点魔法伤害，并使其攻击速度降低 {asDown}%，持续 {dur} 秒。',
        scale: { hits: [2, 2, 3], dmg: [140, 215, 335], asDown: [20, 25, 30], dur: [3, 3.5, 4] }
      }
    },
    chenkai: {
      id: 'chenkai', name: '陈楷', subject: '数学', classes: [1, 4], cost: 1, avatar: '楷',
      tagline: '1班 · 4班',
      hp: 600, atk: 51, armor: 24, mr: 26, atkInterval: 0.95, range: 2, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '因式分解', kind: 'aoe', color: SUBJECTS['数学'].color,
        desc: '以当前目标为中心，把式子拆开——对周围 1 格内的敌人造成 {dmg} 点魔法伤害。',
        scale: { dmg: [150, 230, 355] }
      }
    },
    yangkun: {
      id: 'yangkun', name: '杨坤', subject: '数学', classes: [5, 7], cost: 3, leader: true, avatar: '坤',
      tagline: '数学学科组长 · 5班 · 7班',
      hp: 740, atk: 62, armor: 30, mr: 31, atkInterval: 0.95, range: 2, moveInterval: 0.42, maxMana: 85,
      skill: {
        name: '空间向量', kind: 'multi', color: SUBJECTS['数学'].color,
        desc: '向最近的 {hits} 名敌人各抛出一组空间向量，造成 {dmg} 点魔法伤害，并使其攻击速度降低 {asDown}%，持续 {dur} 秒。',
        scale: { hits: [3, 3, 4], dmg: [155, 240, 370], asDown: [15, 18, 22], dur: [3, 3.5, 4] }
      }
    },
    chenmengwei: {
      id: 'chenmengwei', name: '陈孟伟', subject: '数学', classes: [11], cost: 4, vicePrincipal: true, avatar: '孟',
      minRound: 6,
      tagline: '副校长 · 数学老师 · 11班',
      hp: 1120, atk: 86, armor: 48, mr: 40, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 85,
      passive: { name: '副校长', desc: '只要陈孟伟上阵，全体友方技能伤害与法术强度提升 14%。' },
      skill: {
        name: '因材施教', kind: 'single', color: SUBJECTS['数学'].color,
        desc: '对当前目标造成 {dmg} 点魔法伤害，并使其攻击力降低 {pct}%、沉默 {dur} 秒；同时为生命最低的友方附加 {shield} 点护盾，持续 4 秒。',
        scale: { dmg: [360, 560, 840], pct: [30, 35, 42], dur: [2, 2.4, 2.8], shield: [160, 250, 380] }
      }
    },
    panyaping: {
      id: 'panyaping', name: '潘亚萍', subject: '生物', classes: [11, 13], cost: 3, leader: true, avatar: '萍',
      tagline: '生物学科组长 · 11班 · 13班',
      hp: 710, atk: 57, armor: 28, mr: 30, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '同化作用', kind: 'multi', color: SUBJECTS['生物'].color,
        desc: '对最近的 {hits} 名敌人各造成 {dmg} 点魔法伤害，并为自己恢复相当于实际伤害 {pct}% 的生命。',
        scale: { hits: [2, 2, 3], dmg: [115, 180, 280], pct: [40, 45, 55] }
      }
    },
    dingjiyang: {
      id: 'dingjiyang', name: '丁激扬', subject: '化学', classes: [11, 12], headTeacher: 11, cost: 4, leader: true, avatar: '扬',
      tagline: '化学学科组长 · 11班班主任 · 12班',
      hp: 720, atk: 58, armor: 30, mr: 31, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 80,
      skill: {
        name: '氧化还原', kind: 'aoe', color: SUBJECTS['化学'].color,
        desc: '对目标周围 1 格内的敌人造成 {dmg} 点魔法伤害，并使其攻击力降低 {pct}%，持续 {dur} 秒。',
        scale: { dmg: [190, 300, 455], pct: [24, 29, 34], dur: [4, 4, 5] }
      }
    },
    linyong: {
      id: 'linyong', name: '林勇', subject: '物理', classes: [10, 13], cost: 3, leader: true, avatar: '勇',
      tagline: '物理学科组长 · 10班 · 13班',
      hp: 900, atk: 76, armor: 45, mr: 32, atkInterval: 1.05, range: 1, moveInterval: 0.42, maxMana: 80,
      skill: {
        name: '力学冲击', kind: 'single', color: SUBJECTS['物理'].color,
        desc: '对当前目标造成 {pct}% 攻击力的物理伤害，并眩晕其 {dur} 秒。',
        scale: { pct: [270, 295, 340], dur: [1.6, 1.7, 1.9] }
      }
    },
    liuyiming: {
      id: 'liuyiming', name: '刘一鸣', subject: '物理', classes: [8, 9], cost: 1, avatar: '鸣',
      tagline: '8班 · 9班',
      hp: 620, atk: 54, armor: 25, mr: 27, atkInterval: 0.96, range: 1, moveInterval: 0.42, maxMana: 75,
      skill: {
        name: '兰花指', kind: 'single', color: SUBJECTS['物理'].color,
        desc: '对生命最低的敌人轻轻一弹，造成 {pct}% 攻击力的物理伤害，并使其攻击力降低 {down}%，持续 {dur} 秒。',
        scale: { pct: [230, 255, 300], down: [22, 27, 32], dur: [3, 3.5, 4] }
      }
    },
    zhangmingzhe: {
      id: 'zhangmingzhe', name: '张明哲', subject: '物理', classes: [11, 12], cost: 1, avatar: '哲',
      tagline: '11班 · 12班',
      hp: 610, atk: 50, armor: 24, mr: 28, atkInterval: 0.95, range: 3, moveInterval: 0.42, maxMana: 85,
      skill: {
        name: '电磁感应', kind: 'chain', color: SUBJECTS['物理'].color,
        desc: '释放连锁闪电，依次击中最多 3 名敌人，分别造成 {d1} / {d2} / {d3} 点魔法伤害，并眩晕首个目标 {dur} 秒。',
        scale: { d1: [140, 225, 350], d2: [105, 170, 265], d3: [75, 120, 185], dur: [1, 1, 1.2] }
      }
    },
    zhangdie: {
      id: 'zhangdie', name: '张蝶', subject: '化学', classes: [13, 10], director: true, cost: 4, avatar: '蝶',
      minRound: 6,
      tagline: '年级主任 · 化学老师 · 13班 · 10班',
      hp: 1120, atk: 88, armor: 49, mr: 38, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 80,
      passive: { name: '年级主任', desc: '只要张蝶上阵，全体友方攻击力与法术强度提升 14%。' },
      skill: {
        name: '化学爆炸', kind: 'aoe', color: SUBJECTS['化学'].color,
        desc: '在敌人最密集处引爆，对周围 2 格内的敌人造成 {dmg} 点魔法伤害，并眩晕 {dur} 秒。',
        scale: { dmg: [330, 510, 780], dur: [1.6, 1.7, 1.9] }
      }
    },
    wangjuncheng: {
      id: 'wangjuncheng', name: '王俊成', subject: '管理', classes: [], cost: 5, principal: true, avatar: '成',
      minRound: 8,
      tagline: '校长 · 自动加入人数最多的班级',
      hp: 1280, atk: 98, armor: 54, mr: 44, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 70,
      executePct: [10, 15, 20],
      passive: { name: '校长', desc: '上阵时自动加入人数最多的班级；普攻与技能对生命不高于斩杀线的敌人直接斩杀（1/2/3 星分别为 10%/15%/20%）。' },
      skill: {
        name: '校长训话', kind: 'aoe', color: SUBJECTS['管理'].color,
        desc: '在敌人最密集处引爆，对周围 2 格内的敌人造成 {dmg} 点魔法伤害并眩晕 {dur} 秒；对生命不高于 {exec}% 的敌人直接斩杀。',
        scale: { dmg: [380, 580, 880], dur: [1.4, 1.6, 1.8], exec: [10, 15, 20] }
      }
    },
    dingfeng: {
      id: 'dingfeng', name: '丁峰', subject: '管理', classes: [], cost: 5, principal: true, avatar: '峰',
      minRound: 8,
      tagline: '校长 · 自动加入人数最多的班级',
      hp: 1280, atk: 98, armor: 54, mr: 44, atkInterval: 1.0, range: 2, moveInterval: 0.42, maxMana: 70,
      passive: { name: '知人善任', desc: '自己参与击杀或助攻后：若法力低于一半，则回复至一半；若法力达到或超过一半，则技能立即刷新。' },
      skill: {
        name: '统筹全局', kind: 'aoe', color: SUBJECTS['管理'].color,
        desc: '在敌人最密集处引爆，对周围 2 格内的敌人造成 {dmg} 点魔法伤害并眩晕 {dur} 秒。',
        scale: { dmg: [380, 580, 880], dur: [1.4, 1.6, 1.8] }
      }
    }
  };

  const HERO_ORDER = ['gaoju', 'gexiaofeng', 'yeqing', 'limeng', 'biandongyan', 'nanyang', 'xuran', 'wangwentao', 'huzimo', 'tanyong', 'fandenglin', 'chenkai', 'yangkun', 'chenmengwei', 'liuzhipeng', 'zouwen', 'shaoxinning', 'panyaping', 'dingjiyang', 'zhangdie', 'linyong', 'liuyiming', 'zhangmingzhe', 'wangjuncheng', 'dingfeng'];
  const ZHANGDIE_PASSIVE = { atkPct: 14, apPct: 14 };
  const CHEN_PASSIVE = { skillPct: 14, apPct: 14 };

  function getHero(heroId) {
    return HEROES[heroId] || null;
  }

  // 王俊成与丁峰是两位不同校长：同一位玩家只要场上或备战席拥有其中一位，就不能再购买另一位
  const PRINCIPAL_RIVALS = { wangjuncheng: 'dingfeng', dingfeng: 'wangjuncheng' };
  function purchaseBlockReason(units, heroId, banned) {
    if (banned && banned.indexOf(heroId) >= 0) return 'banned';
    const other = PRINCIPAL_RIVALS[heroId];
    if (other && (units || []).some((u) => u && u.heroId === other)) return 'exclusive';
    return '';
  }

  // ---------- 羁绊 ----------
  // team: 对全体友方生效；cls: 只对对应班级的老师生效；同一条羁绊达到更高档位时只取最高档。
  const TRAITS = [
    {
      id: 'subject_chinese', kind: 'subject', subject: '语文', name: '语文', icon: '语', color: SUBJECTS['语文'].color,
      thresholds: [2, 4, 6],
      tiers: [
        { name: '书声琅琅', desc: '友方全体法术强度 +12%，最终伤害 +4%', team: { apPct: 12, finalPct: 4 } },
        { name: '妙笔生花', desc: '友方全体法术强度 +28%，最终伤害 +8%', team: { apPct: 28, finalPct: 8 } },
        { name: '锦绣文章', desc: '友方全体法术强度 +55%，最终伤害 +16%，每秒回复 1.5% 最大生命', team: { apPct: 55, finalPct: 16, regenPct: 1.5 } }
      ]
    },
    {
      id: 'subject_math', kind: 'subject', subject: '数学', name: '数学', icon: '数', color: SUBJECTS['数学'].color,
      thresholds: [2, 4, 6],
      tiers: [
        { name: '逻辑严谨', desc: '友方全体技能伤害 +10%，受到伤害 -4%', team: { skillPct: 10, dmgReducePct: 4 } },
        { name: '格物致知', desc: '友方全体技能伤害 +20%，受到伤害 -8%', team: { skillPct: 20, dmgReducePct: 8 } },
        { name: '运筹帷幄', desc: '友方全体技能伤害 +40%，受到伤害 -15%，最终伤害 +8%', team: { skillPct: 40, dmgReducePct: 15, finalPct: 8 } }
      ]
    },
    {
      id: 'subject_english', kind: 'subject', subject: '英语', name: '英语', icon: '英', color: SUBJECTS['英语'].color,
      thresholds: [2],
      tiers: [{ name: '国际视野', desc: '友方全体攻击速度 +12%，受到伤害 -4%', team: { asPct: 12, dmgReducePct: 4 } }]
    },
    {
      id: 'subject_physics', kind: 'subject', subject: '物理', name: '物理', icon: '物', color: SUBJECTS['物理'].color,
      thresholds: [2, 4],
      tiers: [
        { name: '力学奇迹', desc: '友方全体攻击力 +18%，最终伤害 +5%', team: { atkPct: 18, finalPct: 5 } },
        { name: '电磁风暴', desc: '友方全体攻击力 +32%，最终伤害 +10%', team: { atkPct: 32, finalPct: 10 } }
      ]
    },
    {
      id: 'subject_chemistry', kind: 'subject', subject: '化学', name: '化学', icon: '化', color: SUBJECTS['化学'].color,
      thresholds: [2],
      tiers: [{ name: '实验精神', desc: '友方全体法术强度 +12%，每秒回复 1.5% 最大生命', team: { apPct: 12, regenPct: 1.5 } }]
    },
    {
      id: 'subject_biology', kind: 'subject', subject: '生物', name: '生物', icon: '生', color: SUBJECTS['生物'].color,
      thresholds: [1, 2],
      tiers: [
        { name: '生命奥秘', desc: '友方全体最大生命 +10%', team: { hpPct: 10 } },
        { name: '生生不息', desc: '友方全体最大生命 +20%，每秒回复 2% 最大生命', team: { hpPct: 20, regenPct: 2 } }
      ]
    },
    {
      id: 'class_13', kind: 'class', cls: 13, name: '13班', icon: '13', color: '#f3c969',
      thresholds: [2, 4, 6],
      tiers: [
        { name: '素质2班', desc: '13班老师 最大生命 +18%，法术强度 +10%，受到伤害 -5%', cls: { hpPct: 18, apPct: 10, dmgReducePct: 5 } },
        { name: '素质2班·进阶', desc: '13班老师 最大生命 +35%，法术强度 +22%，受到伤害 -10%', cls: { hpPct: 35, apPct: 22, dmgReducePct: 10 } },
        { name: '素质2班·完全体', desc: '13班老师 最大生命 +55%，法术强度 +35%，受到伤害 -15%，每秒回复 1.5% 最大生命', cls: { hpPct: 55, apPct: 35, dmgReducePct: 15, regenPct: 1.5 } }
      ]
    },
    {
      id: 'class_12', kind: 'class', cls: 12, name: '12班', icon: '12', color: '#ff9fc6',
      thresholds: [2, 4, 6],
      tiers: [
        { name: '素质1班', desc: '12班老师 法术强度 +20%，攻击速度 +10%', cls: { apPct: 20, asPct: 10 } },
        { name: '素质1班·进阶', desc: '12班老师 法术强度 +40%，攻击速度 +20%，最终伤害 +6%', cls: { apPct: 40, asPct: 20, finalPct: 6 } },
        { name: '素质1班·完全体', desc: '12班老师 法术强度 +60%，攻击速度 +32%，最终伤害 +12%', cls: { apPct: 60, asPct: 32, finalPct: 12 } }
      ]
    },
    {
      id: 'class_11', kind: 'class', cls: 11, name: '11班', icon: '11', color: '#7dd3fc',
      thresholds: [2, 4, 6],
      tiers: [
        { name: '邓班', desc: '11班老师 攻击力 +22%，技能伤害 +15%', cls: { atkPct: 22, skillPct: 15 } },
        { name: '邓班·进阶', desc: '11班老师 攻击力 +36%，技能伤害 +26%，最终伤害 +8%', cls: { atkPct: 36, skillPct: 26, finalPct: 8 } },
        { name: '邓班·完全体', desc: '11班老师 攻击力 +55%，技能伤害 +40%，最终伤害 +14%', cls: { atkPct: 55, skillPct: 40, finalPct: 14 } }
      ]
    },
    {
      id: 'class_10', kind: 'class', cls: 10, name: '10班', icon: '10', color: '#86efac',
      thresholds: [2, 4, 6],
      tiers: [
        { name: '理科实验2班', desc: '10班老师 攻击速度 +15%，法术强度 +18%，每秒回复 1.5% 最大生命', cls: { asPct: 15, apPct: 18, regenPct: 1.5 } },
        { name: '理科实验2班·进阶', desc: '10班老师 攻击速度 +28%，法术强度 +32%，每秒回复 2% 最大生命', cls: { asPct: 28, apPct: 32, regenPct: 2 } },
        { name: '理科实验2班·完全体', desc: '10班老师 攻击速度 +45%，法术强度 +50%，每秒回复 3% 最大生命，最终伤害 +8%', cls: { asPct: 45, apPct: 50, regenPct: 3, finalPct: 8 } }
      ]
    },
    {
      id: 'class_1', kind: 'class', cls: 1, name: '1班', icon: '01', color: '#fca5a5',
      thresholds: [2],
      tiers: [{ name: '启明班', desc: '1班老师 最大生命 +10%，攻击力 +10%', cls: { hpPct: 10, atkPct: 10 } }]
    },
    {
      id: 'class_2', kind: 'class', cls: 2, name: '2班', icon: '02', color: '#93c5fd',
      thresholds: [2],
      tiers: [{ name: '知行班', desc: '2班老师 法术强度 +12%，攻击速度 +8%', cls: { apPct: 12, asPct: 8 } }]
    },
    {
      id: 'class_3', kind: 'class', cls: 3, name: '3班', icon: '03', color: '#86efac',
      thresholds: [2],
      tiers: [{ name: '青禾班', desc: '3班老师 最大生命 +12%，受到伤害 -4%', cls: { hpPct: 12, dmgReducePct: 4 } }]
    },
    {
      id: 'class_4', kind: 'class', cls: 4, name: '4班', icon: '04', color: '#c4b5fd',
      thresholds: [2],
      tiers: [{ name: '云帆班', desc: '4班老师 攻击速度 +12%，最终伤害 +3%', cls: { asPct: 12, finalPct: 3 } }]
    },
    {
      id: 'class_5', kind: 'class', cls: 5, name: '5班', icon: '05', color: '#fcd34d',
      thresholds: [2],
      tiers: [{ name: '星火班', desc: '5班老师 攻击力 +12%，最终伤害 +3%', cls: { atkPct: 12, finalPct: 3 } }]
    },
    {
      id: 'class_7', kind: 'class', cls: 7, name: '7班', icon: '07', color: '#f9a8d4',
      thresholds: [2],
      tiers: [{ name: '凌云班', desc: '7班老师 法术强度 +10%，每秒回复 1.5% 最大生命', cls: { apPct: 10, regenPct: 1.5 } }]
    },
    {
      id: 'class_6', kind: 'class', cls: 6, name: '6班', icon: '06', color: '#fda4af',
      thresholds: [2],
      tiers: [{ name: '活力班', desc: '6班老师 最大生命 +15%，攻击力 +15%，受到伤害 -5%', cls: { hpPct: 15, atkPct: 15, dmgReducePct: 5 } }]
    },
    {
      id: 'class_9', kind: 'class', cls: 9, name: '9班', icon: '09', color: '#60a5fa',
      thresholds: [2, 3],
      tiers: [
        { name: '9班·笃行', desc: '9班老师 法术强度 +12%，最终伤害 +3%', cls: { apPct: 12, finalPct: 3 } },
        { name: '9班·致远', desc: '9班老师 法术强度 +24%，技能伤害 +10%，最终伤害 +6%', cls: { apPct: 24, skillPct: 10, finalPct: 6 } }
      ]
    },
    {
      id: 'class_8', kind: 'class', cls: 8, name: '8班', icon: '08', color: '#a78bfa',
      thresholds: [2, 3],
      tiers: [
        { name: '8班·求索', desc: '8班老师 最大生命 +15%，攻击力 +12%', cls: { hpPct: 15, atkPct: 12 } },
        { name: '8班·破茧', desc: '8班老师 最大生命 +28%，攻击力 +22%，最终伤害 +5%', cls: { hpPct: 28, atkPct: 22, finalPct: 5 } }
      ]
    },
    {
      id: 'special_management', kind: 'special', key: 'management', name: '管理层', icon: '管', color: '#ffd166',
      thresholds: [2, 3],
      tiers: [
        { name: '中层管理', desc: '友方全体最终伤害 +8%，最大生命 +10%，受到伤害 -5%', team: { finalPct: 8, hpPct: 10, dmgReducePct: 5 } },
        { name: '铁三角', desc: '友方全体最终伤害 +12%，最大生命 +15%，受到伤害 -8%，每秒回复 1.5% 最大生命', team: { finalPct: 12, hpPct: 15, dmgReducePct: 8, regenPct: 1.5 } }
      ]
    },
    {
      id: 'special_clone', kind: 'special', key: 'clone', name: '克隆', icon: '克', color: '#c084fc',
      thresholds: [1],
      tiers: [
        { name: '单克隆', desc: '战斗开始时，克隆 1 名来自已成型「六人班羁绊」的老师，生命/攻击/法强等数值为原老师的 25%', cloneCount: 1, clonePct: 25 }
      ]
    },
    {
      id: 'special_steal', kind: 'special', key: 'steal', name: '偷钱', icon: '偷', color: '#f472b6',
      thresholds: [1],
      tiers: [
        { name: '顺手牵羊', desc: '每回合结算时从对手处偷取 1 金币', stealGold: 1 }
      ]
    },
    {
      id: 'class_headteacher', kind: 'special', key: 'headteacher', name: '班主任', icon: '班', color: '#ffb86b',
      thresholds: [2, 4],
      tiers: [
        { name: '班主任', desc: '每回合额外获得 2 金币', team: { goldPerRound: 2 } },
        { name: '金牌班主任', desc: '每回合额外获得 4 金币', team: { goldPerRound: 4 } }
      ]
    }
  ];

  function getTrait(traitId) {
    return TRAITS.find((t) => t.id === traitId) || null;
  }

  function emptyMods() {
    return { hpPct: 0, atkPct: 0, apPct: 0, asPct: 0, skillPct: 0, finalPct: 0, dmgReducePct: 0, regenPct: 0, goldPerRound: 0 };
  }

  function addMods(dst, src) {
    if (!src) return dst;
    for (const k of Object.keys(dst)) {
      if (typeof src[k] === 'number') dst[k] += src[k];
    }
    return dst;
  }

  function scaleMods(src, factor) {
    const dst = emptyMods();
    if (!src) return dst;
    for (const k of Object.keys(dst)) if (typeof src[k] === 'number') dst[k] = src[k] * factor;
    return dst;
  }

  function boostDesc(desc, factor) {
    return String(desc).replace(/(\d+(?:\.\d+)?)/g, function (m) {
      return String(Math.round(Number(m) * factor * 100) / 100);
    });
  }

  function getBook(bookId) {
    const id = String(bookId == null ? '' : bookId);
    const fixed = BOOKS.find((b) => b.id === id);
    if (fixed) return fixed;
    // 动态装备：全能高手 / 勤劳代课
    if (id.indexOf('omni:') === 0) {
      const subject = id.slice(5);
      const meta = SUBJECTS[subject];
      if (!meta) return null;
      if (!TRAITS.some((t) => t.kind === 'subject' && t.subject === subject)) return null;
      return {
        id, kind: 'omni', subject, name: subject + '全能高手', icon: '全', color: meta.color, cost: 0,
        team: {}, desc: '全能高手：穿戴者保留自身学科羁绊，同时视为' + subject + '老师，并享受' + subject + '学科羁绊。'
      };
    }
    if (id.indexOf('sub:') === 0) {
      const cls = Number(id.slice(4));
      if (!Number.isInteger(cls) || cls < 1) return null;
      const classTrait = TRAITS.find((t) => t.kind === 'class' && t.cls === cls);
      if (!classTrait) return null;
      return {
        id, kind: 'substitute', cls, subject: '班级', name: cls + '班勤劳代课', icon: '代', color: classTrait.color || '#fda4af', cost: 0,
        team: {}, desc: '勤劳代课：穿戴者保留自身班级羁绊，同时兼任' + cls + '班成员，并享受' + cls + '班班级羁绊。'
      };
    }
    return null;
  }

  /** 兼容旧版单个 bookId 和新版 bookIds 数组；每个单位最多穿戴 MAX_BOOKS_PER_UNIT 本 */
  function unitBookIds(unit) {
    if (!unit) return [];
    if (Array.isArray(unit.bookIds)) return unit.bookIds.slice(0, MAX_BOOKS_PER_UNIT);
    return unit.bookId ? [unit.bookId] : [];
  }

  function computeBookMods(bookIds) {
    const mods = emptyMods();
    for (const id of bookIds || []) {
      const book = getBook(id);
      if (book) addMods(mods, book.team);
    }
    return mods;
  }

  function uniqPush(arr, v) {
    if (v != null && arr.indexOf(v) < 0) arr.push(v);
  }

  function bookExtras(bookIds) {
    const subjects = [], classes = [];
    for (const id of bookIds || []) {
      const b = getBook(id);
      if (!b) continue;
      if (b.kind === 'omni') uniqPush(subjects, b.subject);
      else if (b.kind === 'substitute') uniqPush(classes, b.cls);
    }
    return { subjects, classes };
  }

  function majorityClass(heroes) {
    const counts = {};
    for (const h of heroes || []) {
      if (!h || h.principal) continue;
      for (const c of h.classes || []) counts[c] = (counts[c] || 0) + 1;
    }
    let best = null, bestN = 0;
    for (const key of Object.keys(counts)) {
      const n = counts[key], cls = Number(key);
      if (n > bestN || (n === bestN && best != null && cls < best)) { best = cls; bestN = n; }
    }
    return bestN > 0 ? best : null;
  }

  function effectiveClassesFor(heroOrId, heroes) {
    const hero = typeof heroOrId === 'string' ? HEROES[heroOrId] : heroOrId;
    if (!hero) return [];
    if (!hero.principal) return (hero.classes || []).slice();
    const pc = majorityClass(heroes || []);
    return pc == null ? [] : [pc];
  }

  /**
   * 把上阵单位换算成“实际生效的老师”。同一 heroId 的多个单位只算一位老师；
   * 其身上所有装备的学科/班级效果合并计算。王俊成按其他老师人数最多的班级入职。
   */
  function buildTeacherContext(boardUnits) {
    const groups = new Map();
    for (const raw of boardUnits || []) {
      const u = typeof raw === 'string' ? { heroId: raw, star: 1, bookIds: [] } : raw;
      if (!u || !HEROES[u.heroId]) continue;
      if (!groups.has(u.heroId)) groups.set(u.heroId, []);
      groups.get(u.heroId).push(u);
    }
    const temp = [];
    for (const [id, units] of groups) {
      const hero = HEROES[id];
      let primary = units[0];
      for (const u of units) if ((u.star || 1) > (primary.star || 1)) primary = u;
      const extraSubjects = [], extraClasses = [];
      for (const u of units) {
        const ex = bookExtras(unitBookIds(u));
        for (const s of ex.subjects) uniqPush(extraSubjects, s);
        for (const c of ex.classes) uniqPush(extraClasses, c);
      }
      temp.push({
        id, hero, units, unit: primary,
        baseClasses: hero.principal ? [] : (hero.classes || []).slice(),
        extraSubjects, extraClasses
      });
    }
    const pc = majorityClass(temp.filter((t) => !t.hero.principal).map((t) => ({
      principal: false,
      classes: Array.from(new Set(t.baseClasses.concat(t.extraClasses)))
    })));
    const teachers = temp.map((t) => {
      const classes = [];
      if (t.hero.principal) {
        if (pc != null) classes.push(pc);
        for (const c of t.extraClasses) uniqPush(classes, c);
      } else {
        for (const c of t.baseClasses) uniqPush(classes, c);
        for (const c of t.extraClasses) uniqPush(classes, c);
      }
      const subjects = [];
      uniqPush(subjects, t.hero.subject);
      for (const s of t.extraSubjects) uniqPush(subjects, s);
      return { id: t.id, hero: t.hero, unit: t.unit, classes, subjects };
    });
    const byHeroId = new Map(teachers.map((t) => [t.id, t]));
    return { teachers, byHeroId, principalClass: pc };
  }

  function sixBondCountFromTeachers(teachers) {
    let n = 0;
    for (const t of TRAITS) {
      if (t.kind !== 'class' || t.thresholds.indexOf(6) < 0) continue;
      if (teachers.filter((tc) => tc.classes.indexOf(t.cls) >= 0).length >= 6) n++;
    }
    return n;
  }

  function sixBondCount(heroes) {
    const units = (heroes || []).map((h) => {
      if (typeof h === 'string') return { heroId: h, star: 1, bookIds: [] };
      if (h && h.heroId) return h;
      return { heroId: h.id, star: 1, bookIds: [] };
    });
    return sixBondCountFromTeachers(buildTeacherContext(units).teachers);
  }

  function traitCount(trait, teachers) {
    if (trait.kind === 'subject') return teachers.filter((t) => t.subjects.indexOf(trait.subject) >= 0).length;
    if (trait.kind === 'class') return teachers.filter((t) => t.classes.indexOf(trait.cls) >= 0).length;
    if (trait.kind === 'special') {
      if (trait.key === 'management') return teachers.filter((t) => t.hero.director || t.hero.vicePrincipal || t.hero.principal).length;
      if (trait.key === 'headteacher') return teachers.filter((t) => t.hero.headTeacher).length;
      if (trait.key === 'clone' || trait.key === 'steal') return sixBondCountFromTeachers(teachers);
    }
    return 0;
  }

  /**
   * 根据上阵单位计算羁绊。装备的“全能高手/勤劳代课”会让老师获得额外学科/班级。
   * 同名老师重复上阵只算 1 位；王俊成会自动加入人数最多的班级。
   * 第三参数兼容旧调用（旧版传入 heroId 数组时自动转换）。
   */
  function computeSynergy(boardUnits) {
    const ctx = buildTeacherContext(boardUnits);
    const teachers = ctx.teachers;
    const principalClass = ctx.principalClass;
    const sixBonds = sixBondCountFromTeachers(teachers);

    const traits = TRAITS.map((t) => {
      let effectiveTiers = t.tiers;
      let leaderBoost = false;
      if (t.kind === 'subject' && teachers.some((tc) => tc.hero.subject === t.subject && tc.hero.leader)) {
        leaderBoost = true;
        effectiveTiers = t.tiers.map(function (tier) {
          const nt = Object.assign({}, tier);
          nt.desc = boostDesc(tier.desc, 1.25);
          if (tier.team) nt.team = scaleMods(tier.team, 1.25);
          return nt;
        });
      }
      const count = traitCount(t, teachers);
      let active = -1;
      for (let i = 0; i < t.thresholds.length; i++) if (count >= t.thresholds[i]) active = i;
      const nextThreshold = active + 1 < t.thresholds.length ? t.thresholds[active + 1] : null;
      return Object.assign({}, t, {
        count,
        active,
        tiers: effectiveTiers,
        tier: active >= 0 ? effectiveTiers[active] : null,
        nextThreshold,
        leaderBoost
      });
    });

    const teamMods = emptyMods();
    const classMods = {};
    let cloneCount = 0, clonePct = 0, stealGold = 0;
    for (const tr of traits) {
      if (tr.active < 0) continue;
      if (tr.kind === 'class') {
        if (!classMods[tr.cls]) classMods[tr.cls] = emptyMods();
        addMods(classMods[tr.cls], tr.tier.cls);
      } else {
        addMods(teamMods, tr.tier.team);
      }
      if (tr.kind === 'special' && tr.key === 'clone') { cloneCount = tr.tier.cloneCount || 0; clonePct = tr.tier.clonePct || 0; }
      if (tr.kind === 'special' && tr.key === 'steal') stealGold = tr.tier.stealGold || 0;
    }
    // 张蝶的专属被动（与「管理层」羁绊叠加）
    const directorPassive = ctx.byHeroId.has('zhangdie');
    if (directorPassive) {
      teamMods.atkPct += ZHANGDIE_PASSIVE.atkPct;
      teamMods.apPct += ZHANGDIE_PASSIVE.apPct;
    }
    // 陈孟伟的专属被动（与「管理层」羁绊叠加）
    const vicePrincipalPassive = ctx.byHeroId.has('chenmengwei');
    if (vicePrincipalPassive) {
      teamMods.skillPct += CHEN_PASSIVE.skillPct;
      teamMods.apPct += CHEN_PASSIVE.apPct;
    }
    const principalPassive = ctx.byHeroId.has('wangjuncheng');
    return {
      traits,
      teamMods,
      classMods,
      activeCount: traits.filter((t) => t.active >= 0).length,
      directorPassive,
      vicePrincipalPassive,
      principalPassive,
      principalClass,
      sixBonds,
      cloneCount,
      clonePct,
      stealGold,
      goldPerRound: teamMods.goldPerRound,
      teacherInfo: teachers.map((tc) => ({
        id: tc.id,
        classes: tc.classes.slice(),
        subjects: tc.subjects.slice(),
        bookIds: unitBookIds(tc.unit)
      }))
    };
  }

  // 每 3 轮一次的免费装备选择：3 件固定装备 + 1 件随机特殊装备（两类特殊装备不会同时出现）
  function rollEquipmentOffers(rng) {
    rng = typeof rng === 'function' ? rng : Math.random;
    const shuffle = (arr) => {
      const a = arr.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.min(i, Math.max(0, Math.floor(rng() * (i + 1))));
        const t = a[i]; a[i] = a[j]; a[j] = t;
      }
      return a;
    };
    const base = shuffle(BOOKS.map((b) => b.id)).slice(0, 3);
    const subjects = TRAITS.filter((t) => t.kind === 'subject').map((t) => t.subject);
    const classes = TRAITS.filter((t) => t.kind === 'class').map((t) => t.cls);
    let special;
    if (rng() < 0.5) {
      const i = Math.min(subjects.length - 1, Math.floor(rng() * subjects.length));
      special = 'omni:' + subjects[Math.max(0, i)];
    } else {
      const i = Math.min(classes.length - 1, Math.floor(rng() * classes.length));
      special = 'sub:' + classes[Math.max(0, i)];
    }
    return shuffle(base.concat([special]));
  }

  // ---------- 技能文案 / 面板数值 ----------
  function skillText(heroOrId, star) {
    const hero = typeof heroOrId === 'string' ? HEROES[heroOrId] : heroOrId;
    if (!hero || !hero.skill) return '';
    const si = Math.max(0, Math.min(2, (star || 1) - 1));
    let text = hero.skill.desc;
    for (const k of Object.keys(hero.skill.scale)) {
      const v = hero.skill.scale[k][si];
      text = text.split('{' + k + '}').join(String(v));
    }
    return text;
  }

  function baseStatsAtStar(heroId, star) {
    const hero = HEROES[heroId];
    if (!hero) return null;
    const si = Math.max(0, Math.min(2, (star || 1) - 1));
    return {
      hp: Math.round(hero.hp * STAR_HP[si]),
      atk: Math.round(hero.atk * STAR_ATK[si]),
      armor: hero.armor + STAR_ARMOR_ADD[si],
      mr: hero.mr + STAR_ARMOR_ADD[si],
      atkInterval: hero.atkInterval,
      range: hero.range,
      moveInterval: hero.moveInterval,
      maxMana: hero.maxMana
    };
  }

  // ---------- 等级 / 经验 / 金币 ----------
  function xpNeeded(level) {
    return XP_NEEDED[level] || 0;
  }

  function gainXp(level, xp, amount) {
    let l = level, x = xp + amount, gained = 0;
    while (l < MAX_LEVEL) {
      const need = XP_NEEDED[l];
      if (x >= need) { x -= need; l++; gained++; } else break;
    }
    if (l >= MAX_LEVEL) x = 0;
    return { level: l, xp: x, gained };
  }

  function streakBonus(streak) {
    // 2 连胜及以上，每回合额外 +2 金币；连败没有额外奖励
    return (streak || 0) >= 2 ? WIN_STREAK_EXTRA_GOLD : 0;
  }

  // 每回合基础收入 8 金；winBonus 保留参数以兼容旧调用（当前不再加胜利金）
  // extraGold：班主任羁绊提供的每回合金币
  function calcIncome(gold, streak, winBonus, extraGold) {
    const base = 8;
    const interest = Math.min(5, Math.floor(Math.max(0, gold) / 10));
    const streakGold = streakBonus(streak);
    const win = winBonus ? WIN_BONUS_GOLD : 0;
    const extra = Math.max(0, Number(extraGold) || 0);
    return {
      base, interest, win, streak: streakGold, extra,
      total: base + interest + win + streakGold + extra
    };
  }

  // ---------- 商店 ----------
  function getShopOdds(level) {
    const odds = SHOP_ODDS[level] != null ? SHOP_ODDS[level] : SHOP_ODDS[START_LEVEL];
    return { 1: odds[1], 2: odds[2], 3: odds[3], 4: odds[4], 5: odds[5] };
  }

  function rollShop(level, rng, round) {
    // 兼容旧调用 rollShop(level, round)：第 2 个参数为数字时视为回合
    if (typeof rng === 'number' && round === undefined) { round = rng; rng = Math.random; }
    rng = rng || Math.random;
    const curRound = round == null ? 99 : round;
    const odds = getShopOdds(level);
    const pools = { 1: [], 2: [], 3: [], 4: [], 5: [] };
    for (const id of HERO_ORDER) {
      const hero = HEROES[id];
      if (!hero) continue;
      if (curRound < (hero.minRound || 1)) continue;
      if (pools[hero.cost]) pools[hero.cost].push(id);
    }
    const shop = [];
    for (let i = 0; i < 5; i++) {
      const r = rng();
      let acc = 0, cost = 1;
      for (let c = 5; c >= 1; c--) {
        acc += odds[c] || 0;
        if (r < acc) { cost = c; break; }
      }
      let pool = pools[cost];
      if (!pool || !pool.length) {
        for (let c = 4; c >= 1; c--) if (pools[c] && pools[c].length) { pool = pools[c]; break; }
      }
      shop.push(pool[Math.floor(rng() * pool.length)]);
    }
    return shop;
  }

  // ---------- 单位 / 布阵工具 ----------
  function cloneUnits(units) {
    return (units || []).map((u) => {
      const c = Object.assign({}, u, { pos: u.pos.slice(), bookIds: unitBookIds(u) });
      delete c.bookId;
      return c;
    });
  }

  function boardUnitsOf(units) {
    return (units || []).filter((u) => u.zone === 'board');
  }

  function benchUnitsOf(units) {
    return (units || []).filter((u) => u.zone === 'bench');
  }

  function findUnit(units, uid) {
    return (units || []).find((u) => u.uid === uid) || null;
  }

  function occupiedBoardSet(units) {
    const set = new Set();
    for (const u of units) if (u.zone === 'board') set.add(u.pos[0] + ',' + u.pos[1]);
    return set;
  }

  function firstFreeBenchIndex(units) {
    const used = new Set();
    for (const u of units) if (u.zone === 'bench') used.add(u.pos[0]);
    for (let i = 0; i < BENCH_SIZE; i++) if (!used.has(i)) return i;
    return -1;
  }

  function findAutoCell(units, heroId) {
    const hero = HEROES[heroId];
    const occ = occupiedBoardSet(units);
    const preferredRows = hero.range <= 1 ? [3, 2, 0, 1] : [0, 1, 3, 2];
    for (const r of preferredRows) {
      for (const c of COLS_ORDER) {
        if (!occ.has(r + ',' + c)) return { r, c };
      }
    }
    return null;
  }

  function unitPower(unit) {
    const h = HEROES[unit.heroId];
    if (!h) return 0;
    return unit.star * 1000000 + h.cost * 100000 + h.hp * 0.1 + h.atk * 2 + (h.range <= 1 ? 50 : 0);
  }

  /**
   * 同名同星合成高一级（正常 3 张、快速 2 张）；合成后的单位优先保留在棋盘上的那一张。
   * 输入会被替换为新的单位数组（返回）。
   */
  function combineUnits(units, copiesNeeded) {
    const need = needCopies(copiesNeeded);
    let list = cloneUnits(units);
    let upgraded = false;
    const removedBooks = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const star of [1, 2]) {
        const groups = new Map();
        for (const u of list) {
          if (u.star !== star) continue;
          if (!groups.has(u.heroId)) groups.set(u.heroId, []);
          groups.get(u.heroId).push(u);
        }
        for (const arr of groups.values()) {
          if (arr.length < need) continue;
          const onBoard = arr.filter((u) => u.zone === 'board').sort((a, b) => (a.pos[0] - b.pos[0]) || (a.pos[1] - b.pos[1]));
          const onBench = arr.filter((u) => u.zone === 'bench').sort((a, b) => a.pos[0] - b.pos[0]);
          const survivor = onBoard[0] || onBench[0];
          const others = arr.filter((u) => u !== survivor).slice(0, need - 1);
          for (const o of others) for (const bid of unitBookIds(o)) removedBooks.push(bid);
          list = list.filter((u) => others.indexOf(u) < 0);
          survivor.star = star + 1;
          upgraded = true;
          changed = true;
          break;
        }
        if (changed) break;
      }
    }
    return { units: list, upgraded, removedBooks };
  }

  /**
   * 购买/获得一位老师：优先自动上阵（若有空位），否则进备战席；
   * 随后自动合成。若备战席已满且没有触发合成则失败。
   */
  function acquireUnit(units, heroId, level, uid, copiesNeeded) {
    const need = needCopies(copiesNeeded);
    if (!HEROES[heroId]) return { ok: false, reason: '未知老师' };
    let list = cloneUnits(units);
    const rival = PRINCIPAL_RIVALS[heroId];
    if (rival && list.some((u) => u && u.heroId === rival)) {
      return { ok: false, reason: '王俊成和丁峰互斥，同一玩家只能拥有其中一位' };
    }
    const boardCount = list.filter((u) => u.zone === 'board').length;
    let added = null;
    if (boardCount < level) {
      const cell = findAutoCell(list, heroId);
      if (cell) added = { uid, heroId, star: 1, zone: 'board', pos: [cell.r, cell.c], bookIds: [] };
    }
    if (!added) {
      const bi = firstFreeBenchIndex(list);
      if (bi >= 0) added = { uid, heroId, star: 1, zone: 'bench', pos: [bi], bookIds: [] };
      else {
        // 备战席已满：只有能立刻合成时才允许购入
        const pairs = list.filter((u) => u.heroId === heroId && u.star === 1).length;
        if (pairs < need - 1) return { ok: false, reason: '备战席已满' };
        added = { uid, heroId, star: 1, zone: 'bench', pos: [BENCH_SIZE], bookIds: [] };
      }
    }
    list.push(added);
    const combined = combineUnits(list, need);
    list = combined.units;
    const bench = list.filter((u) => u.zone === 'bench')
      .sort((a, b) => (a.pos[0] === BENCH_SIZE ? 999 : a.pos[0]) - (b.pos[0] === BENCH_SIZE ? 999 : b.pos[0]));
    bench.forEach((u, i) => { u.pos = [i]; });
    if (bench.length > BENCH_SIZE || list.filter((u) => u.zone === 'board').length > level) {
      return { ok: false, reason: '备战席已满' };
    }
    return { ok: true, units: list, upgraded: combined.upgraded, removedBooks: combined.removedBooks || [] };
  }

  /** 用于 UI 的“再买一张会升星吗？”判断 */
  function wouldUpgrade(units, heroId, level, copiesNeeded) {
    const res = acquireUnit(units, heroId, level, '__preview_uid__', copiesNeeded);
    return !!(res.ok && res.upgraded);
  }

  /**
   * 自动布阵：挑出战力最高的至多 level 位老师，近战放前排、远程放后排。
   * 其余进备战席。
   */
  function autoArrange(units, level) {
    const all = cloneUnits(units);
    const sorted = all.slice().sort((a, b) => (unitPower(b) - unitPower(a)) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    const n = Math.min(level, sorted.length);
    const chosen = sorted.slice(0, n);
    const rest = sorted.slice(n);
    const meleeCells = [];
    const rangedCells = [];
    for (const r of [3, 2]) for (const c of COLS_ORDER) meleeCells.push([r, c]);
    for (const r of [0, 1]) for (const c of COLS_ORDER) rangedCells.push([r, c]);
    const melee = chosen.filter((u) => HEROES[u.heroId].range <= 1).sort((a, b) => (unitPower(b) - unitPower(a)) || (a.uid < b.uid ? -1 : 1));
    const ranged = chosen.filter((u) => HEROES[u.heroId].range > 1).sort((a, b) => (unitPower(b) - unitPower(a)) || (a.uid < b.uid ? -1 : 1));
    const out = [];
    let mi = 0, ri = 0;
    for (const u of melee) { const cell = meleeCells[mi++]; u.zone = 'board'; u.pos = cell; out.push(u); }
    for (const u of ranged) { const cell = rangedCells[ri++]; u.zone = 'board'; u.pos = cell; out.push(u); }
    rest.forEach((u, i) => { u.zone = 'bench'; u.pos = [i]; out.push(u); });
    return out;
  }

  /** 战斗开始前把备战席老师自动补进空位（不替换已上阵老师） */
  function fillBoard(units, level) {
    const list = cloneUnits(units);
    for (;;) {
      const boardCount = list.filter((u) => u.zone === 'board').length;
      if (boardCount >= level) break;
      const bench = list.filter((u) => u.zone === 'bench').sort((a, b) => (unitPower(b) - unitPower(a)) || (a.uid < b.uid ? -1 : 1));
      if (!bench.length) break;
      let moved = false;
      for (const u of bench) {
        const cell = findAutoCell(list, u.heroId);
        if (!cell) break;
        u.zone = 'board';
        u.pos = [cell.r, cell.c];
        moved = true;
        break;
      }
      if (!moved) break;
    }
    return list;
  }

  // ---------- 战斗模拟 ----------
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function cheb(a, b) {
    return Math.max(Math.abs(a.r - b.r), Math.abs(a.c - b.c));
  }

  /**
   * 生成某一方（side: 0=玩家0，1=玩家1）的战斗单位。
   * boardUnits 为该玩家棋盘上的单位（pos = [ownRow, col]，ownRow 0 为后排，3 为前排）。
   * 自动应用羁绊、专属被动与每位老师各自穿戴的装备；克隆羁绊会复制量化身。
   */
  function buildTeamForBattle(boardUnits, side, books) {
    const synergy = computeSynergy(boardUnits);
    const teamMods = synergy.teamMods;
    const infoByHero = new Map((synergy.teacherInfo || []).map((info) => [info.id, info]));
    const list = [];
    for (const u of boardUnits) {
      const hero = HEROES[u.heroId];
      if (!hero) continue;
      const base = baseStatsAtStar(u.heroId, u.star);
      const total = emptyMods();
      addMods(total, teamMods);
      const bookIds = unitBookIds(u);
      let revivePct = 0;
      for (const bid of bookIds) {
        const book = getBook(bid);
        if (!book) continue;
        if (book.team) addMods(total, book.team);
        revivePct += book.revivePct || 0;
      }
      const info = infoByHero.get(u.heroId);
      const classList = info ? info.classes : [];
      for (const c of classList) if (synergy.classMods[c]) addMods(total, synergy.classMods[c]);
      const maxHp = Math.max(1, Math.round(base.hp * (1 + total.hpPct / 100)));
      const atk = Math.max(1, Math.round(base.atk * (1 + total.atkPct / 100)));
      const uid = (side === 0 ? 'A' : 'B') + u.uid;
      const ownRow = u.pos[0], col = u.pos[1];
      const si = Math.max(0, Math.min(2, (u.star || 1) - 1));
      const unit = {
        uid, ownerUid: u.uid, side, heroId: u.heroId, star: u.star,
        name: hero.name, subject: hero.subject, tagline: hero.tagline,
        r: side === 0 ? 7 - ownRow : ownRow, c: col,
        hp: maxHp, maxHp, atk, armor: base.armor, mr: base.mr, range: base.range,
        atkIntervalBase: base.atkInterval, asMult: 1 + total.asPct / 100,
        moveInterval: base.moveInterval, maxMana: base.maxMana, mana: 0,
        ap: 1 + total.apPct / 100,
        skillMult: 1 + total.skillPct / 100,
        finalMult: 1 + total.finalPct / 100,
        dmgReduce: Math.min(60, total.dmgReducePct) / 100,
        regenPct: Math.max(0, total.regenPct),
        executePct: hero.executePct ? hero.executePct[si] : 0,
        bookIds,
        revivePct,
        revived: false,
        isClone: false,
        stats: { dmgDealt: 0, dmgTaken: 0, heal: 0 },
        shield: 0, shieldUntil: 0, stunUntil: 0, silenceUntil: 0,
        atkDownPct: 0, atkDownUntil: 0, asDownPct: 0, asDownUntil: 0, asUpPct: 0, asUpUntil: 0,
        atkCd: 0, moveCd: 0, alive: true,
        meta: { uid, side, heroId: u.heroId, star: u.star, name: hero.name, subject: hero.subject, tagline: hero.tagline, isClone: false }
      };
      list.push(unit);
    }

    // 克隆羁绊：从“已成型六人班羁绊”的老师中挑战力最高的 N 位，各生成一个量化身
    if (synergy.cloneCount > 0) {
      const sixClasses = synergy.traits
        .filter((tr) => tr.kind === 'class' && tr.count >= 6 && tr.thresholds.indexOf(6) >= 0)
        .map((tr) => tr.cls);
      const eligible = (boardUnits || []).filter((u) => {
        const info = infoByHero.get(u.heroId);
        if (!info) return false;
        return info.classes.some((c) => sixClasses.indexOf(c) >= 0);
      });
      eligible.sort((a, b) => (unitPower(b) - unitPower(a)) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
      const occ = new Set(list.map((u) => u.r + ',' + u.c));
      const sideRows = side === 0 ? [4, 5, 6, 7] : [0, 1, 2, 3];
      const scale = (synergy.clonePct || 0) / 100;
      const n = Math.min(synergy.cloneCount, eligible.length);
      for (let i = 0; i < n; i++) {
        const src = list.find((x) => x.ownerUid === eligible[i].uid);
        if (!src) continue;
        const candidates = [];
        for (const rr of sideRows) for (let cc = 0; cc < BOARD_COLS; cc++) {
          if (!occ.has(rr + ',' + cc)) candidates.push({ r: rr, c: cc });
        }
        if (!candidates.length) break;
        candidates.sort((a, b) => (cheb(a, src) - cheb(b, src)) || (a.r - b.r) || (a.c - b.c));
        const cell = candidates[0];
        occ.add(cell.r + ',' + cell.c);
        const uid = (side === 0 ? 'A' : 'B') + 'clone' + i + '_' + eligible[i].uid;
        const chosenHero = HEROES[src.heroId];
        const clone = {
          uid, ownerUid: null, side, cloneOf: src.uid, isClone: true, heroId: src.heroId, star: src.star,
          name: src.name, subject: src.subject, tagline: src.tagline,
          r: cell.r, c: cell.c,
          hp: Math.max(1, Math.round(src.maxHp * scale)), maxHp: Math.max(1, Math.round(src.maxHp * scale)),
          atk: Math.max(1, Math.round(src.atk * scale)),
          armor: Math.round(src.armor * scale), mr: Math.round(src.mr * scale), range: src.range,
          atkIntervalBase: src.atkIntervalBase, asMult: src.asMult,
          moveInterval: src.moveInterval, maxMana: src.maxMana, mana: 0,
          ap: 1 + (src.ap - 1) * scale,
          skillMult: 1 + (src.skillMult - 1) * scale,
          finalMult: 1 + (src.finalMult - 1) * scale,
          dmgReduce: src.dmgReduce,
          regenPct: src.regenPct,
          executePct: src.executePct,
          bookIds: [], revivePct: 0, revived: false,
          stats: { dmgDealt: 0, dmgTaken: 0, heal: 0 },
          shield: 0, shieldUntil: 0, stunUntil: 0, silenceUntil: 0,
          atkDownPct: 0, atkDownUntil: 0, asDownPct: 0, asDownUntil: 0, asUpPct: 0, asUpUntil: 0,
          atkCd: 0, moveCd: 0, alive: true,
          meta: { uid, side, heroId: src.heroId, star: src.star, name: chosenHero.name, subject: chosenHero.subject, tagline: chosenHero.tagline, isClone: true }
        };
        list.push(clone);
      }
    }
    return list;
  }

  function statusFlags(u, time) {
    let f = 0;
    if (time < u.stunUntil - 1e-9) f |= 1;
    if (time < u.silenceUntil - 1e-9) f |= 2;
    if (time < u.atkDownUntil - 1e-9) f |= 4;
    if (time < u.asDownUntil - 1e-9) f |= 8;
    if (time < u.asUpUntil - 1e-9) f |= 16;
    if (u.shield > 0 && time < u.shieldUntil - 1e-9) f |= 32;
    return f;
  }

  /**
   * 自动战斗。teams 为 [side0 单位, side1 单位]（由 buildTeamForBattle 生成，坐标为全局标准坐标）。
   * 返回可直接发送给浏览器的回放数据：frames（每 200ms 一帧）、events、meta、winner 等。
   */
  function simulateBattle(opts) {
    const teams = opts.teams || [[], []];
    const seed = (opts.seed == null ? Math.floor(Math.random() * 1e9) : opts.seed) >>> 0;
    const round = opts.round || 1;
    const rng = mulberry32((seed ^ Math.imul(round, 2654435761)) >>> 0);
    const units = [];
    for (const side of [0, 1]) for (const u of teams[side] || []) units.push(Object.assign({}, u, { meta: Object.assign({}, u.meta), bookIds: (u.bookIds || []).slice(), stats: { dmgDealt: 0, dmgTaken: 0, heal: 0 } }));

    const meta = units.map((u) => Object.assign({}, u.meta));
    const events = [];
    const frames = [];
    const byUid = new Map(units.map((u) => [u.uid, u]));
    const statsOf = () => units.map((u) => ({
      uid: u.uid, side: u.side, heroId: u.heroId, star: u.star, name: u.name, isClone: !!u.isClone,
      dmgDealt: Math.round(u.stats.dmgDealt), dmgTaken: Math.round(u.stats.dmgTaken), heal: Math.round(u.stats.heal)
    }));

    function snapshot(t) {
      const arr = [];
      for (const u of units) {
        if (!u.alive) continue;
        arr.push([u.uid, u.r, u.c, Math.max(0, Math.round(u.hp)), u.maxHp, Math.floor(u.mana), u.maxMana, Math.round(u.shield || 0), statusFlags(u, t / 1000)]);
      }
      return { t, units: arr };
    }

    const aliveSideCount = (side) => units.reduce((n, u) => n + (u.alive && u.side === side ? 1 : 0), 0);
    let a0 = aliveSideCount(0), a1 = aliveSideCount(1);
    if (a0 === 0 || a1 === 0) {
      frames.push(snapshot(0));
      const winner = a0 > 0 ? 0 : (a1 > 0 ? 1 : null);
      return {
        seed, round, durationMs: 800, frames, events, meta, winner, timedOut: false, stats: statsOf(),
        survivors: units.filter((u) => u.alive).map((u) => ({ side: u.side, uid: u.uid, heroId: u.heroId, star: u.star, clone: !!u.isClone }))
      };
    }

    // 行动顺序每场随机一次，避免先后手偏差
    for (let i = units.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = units[i]; units[i] = units[j]; units[j] = tmp;
    }
    frames.push(snapshot(0));

    let simTime = 0;
    let endTick = 0;

    function emit(ev) {
      ev.t = Math.round(simTime * 1000);
      events.push(ev);
    }
    function posOf(u) { return [u.r, u.c]; }
    function enemiesOf(unit) { return units.filter((u) => u.alive && u.side !== unit.side); }
    function alliesOf(unit) { return units.filter((u) => u.alive && u.side === unit.side); }

    function nearestEnemy(unit) {
      let best = null, bd = Infinity, bhp = Infinity;
      for (const e of units) {
        if (!e.alive || e.side === unit.side) continue;
        const d = cheb(unit, e);
        if (d < bd || (d === bd && (e.hp < bhp || (e.hp === bhp && e.uid < best.uid)))) { best = e; bd = d; bhp = e.hp; }
      }
      return best;
    }

    function effectiveAtk(u, time) {
      let a = u.atk;
      if (time < u.atkDownUntil - 1e-9) a *= (1 - u.atkDownPct / 100);
      return Math.max(1, a);
    }
    function currentAtkInterval(u, time) {
      let as = u.asMult;
      if (time < u.asUpUntil - 1e-9) as *= (1 + u.asUpPct / 100);
      if (time < u.asDownUntil - 1e-9) as *= (1 - u.asDownPct / 100);
      return Math.max(0.25, u.atkIntervalBase / Math.max(0.25, as));
    }

    function emitStatus(target, text) {
      emit({ type: 'status', uid: target.uid, r: target.r, c: target.c, text });
    }

    // 丁峰专属：参与击杀/助攻时改写自己的蓝条；自己的行动结束后再统一结算，避免被技能清零覆盖
    let currentActor = null;
    function boostDingfeng(unit, times) {
      if (!unit || unit.heroId !== 'dingfeng' || !unit.alive) return;
      const n = Math.max(0, times || 0);
      if (!n) return;
      const half = unit.maxMana / 2;
      for (let i = 0; i < n; i++) {
        if (unit.mana < half) unit.mana = half;
        else unit.mana = unit.maxMana;
      }
      emitStatus(unit, unit.mana >= unit.maxMana - 1e-9 ? '技能刷新' : '法力回复');
    }
    function noteTakeDown(unit) {
      if (!unit || unit.heroId !== 'dingfeng' || !unit.alive) return;
      if (unit === currentActor) {
        unit._dingfengPending = (unit._dingfengPending || 0) + 1;
      } else {
        boostDingfeng(unit, 1);
      }
    }
    function flushDingfeng(unit) {
      const n = (unit && unit._dingfengPending) || 0;
      if (unit) unit._dingfengPending = 0;
      if (n > 0) boostDingfeng(unit, n);
    }

    function finishDeath(target, executed, killer) {
      target.hp = 0;
      if (target.revivePct > 0 && !target.revived) {
        target.revived = true;
        target.alive = true;
        target.shield = 0;
        target.hp = Math.max(1, Math.round(target.maxHp * target.revivePct / 100));
        emit({ type: 'revive', uid: target.uid, r: target.r, c: target.c, hp: target.hp, pct: target.revivePct });
        return false;
      }
      target.alive = false;
      target.shield = 0;
      emit({ type: 'death', uid: target.uid, r: target.r, c: target.c, executed: !!executed });
      const credited = new Set();
      if (killer) credited.add(killer);
      if (target._damageBy) for (const src of target._damageBy.values()) credited.add(src);
      target._damageBy = null;
      for (const src of credited) if (src !== target) noteTakeDown(src);
      return true;
    }

    function applyDamage(source, target, amount, dtype, time) {
      if (!target.alive || amount <= 0) return 0;
      amount = Math.max(1, Math.round(amount * (1 - (target.dmgReduce || 0))));
      let remaining = amount;
      if (target.shield > 0 && time < target.shieldUntil - 1e-9) {
        const absorbed = Math.min(target.shield, remaining);
        target.shield -= absorbed;
        remaining -= absorbed;
      }
      const hpBefore = target.hp;
      target.hp = Math.max(0, target.hp - remaining);
      const actual = (hpBefore - target.hp) + (amount - remaining);
      if (source && source.stats) source.stats.dmgDealt += actual;
      if (target.stats) target.stats.dmgTaken += actual;
      if (source && source !== target) {
        if (!target._damageBy) target._damageBy = new Map();
        target._damageBy.set(source.uid, source);
      }
      emit({ type: 'dmg', uid: target.uid, r: target.r, c: target.c, amt: actual || amount, dtype });
      if (target.hp <= 0) {
        finishDeath(target, false, source);
      } else {
        target.mana = Math.min(target.maxMana, target.mana + 6);
      }
      return actual;
    }

    // 王俊成专属：对残血目标直接斩杀（无视护盾）
    function tryExecute(attacker, target, time) {
      if (!attacker.alive || !target.alive) return false;
      const pct = attacker.executePct || 0;
      if (pct <= 0) return false;
      if (target.hp > target.maxHp * pct / 100 + 1e-9) return false;
      const amt = Math.round(target.hp + (target.shield || 0));
      if (attacker.stats) attacker.stats.dmgDealt += target.hp;
      if (target.stats) target.stats.dmgTaken += target.hp;
      emit({ type: 'execute', src: attacker.uid, uid: target.uid, r: target.r, c: target.c, pct, amt });
      finishDeath(target, true, attacker);
      return true;
    }

    function magicDamage(caster, target, baseValue, time) {
      const raw = baseValue * caster.ap * caster.skillMult * caster.finalMult;
      const mitigated = raw * 100 / (100 + target.mr);
      const dealt = applyDamage(caster, target, mitigated, 'mag', time);
      tryExecute(caster, target, time);
      return dealt;
    }
    function physicalDamage(caster, target, rawBase, time) {
      const raw = rawBase * caster.skillMult * caster.finalMult;
      const mitigated = raw * 100 / (100 + target.armor);
      const dealt = applyDamage(caster, target, mitigated, 'phys', time);
      tryExecute(caster, target, time);
      return dealt;
    }

    function basicAttack(attacker, target, time) {
      const raw = effectiveAtk(attacker, time) * attacker.finalMult;
      const mitigated = raw * 100 / (100 + target.armor);
      applyDamage(attacker, target, mitigated, 'phys', time);
      tryExecute(attacker, target, time);
      if (attacker.alive) attacker.mana = Math.min(attacker.maxMana, attacker.mana + 20);
      attacker.atkCd = currentAtkInterval(attacker, time);
    }

    function findStep(unit, target) {
      const occ = new Set();
      for (const u of units) {
        if (!u.alive || u === unit) continue;
        occ.add(u.r * BOARD_COLS + u.c);
      }
      const start = unit.r * BOARD_COLS + unit.c;
      const range = unit.range;
      const queue = [start];
      const prev = new Map([[start, -1]]);
      let goal = -1;
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        if (cur !== start) {
          const r = Math.floor(cur / BOARD_COLS), c = cur % BOARD_COLS;
          if (Math.max(Math.abs(r - target.r), Math.abs(c - target.c)) <= range) { goal = cur; break; }
        }
        const r = Math.floor(cur / BOARD_COLS), c = cur % BOARD_COLS;
        for (const d of DIRS) {
          const nr = r + d[0], nc = c + d[1];
          if (nr < 0 || nr >= 8 || nc < 0 || nc >= BOARD_COLS) continue;
          const nk = nr * BOARD_COLS + nc;
          if (prev.has(nk) || occ.has(nk)) continue;
          prev.set(nk, cur);
          queue.push(nk);
        }
      }
      if (goal !== -1) {
        let cur = goal;
        while (prev.get(cur) !== start && prev.get(cur) !== -1) cur = prev.get(cur);
        return { r: Math.floor(cur / BOARD_COLS), c: cur % BOARD_COLS };
      }
      // 被堵住时退而求其次：走向能更接近目标的空格
      let best = null, bestD = Infinity, bestE = Infinity;
      for (const d of DIRS) {
        const nr = unit.r + d[0], nc = unit.c + d[1];
        if (nr < 0 || nr >= 8 || nc < 0 || nc >= BOARD_COLS) continue;
        if (occ.has(nr * BOARD_COLS + nc)) continue;
        const dd = Math.max(Math.abs(nr - target.r), Math.abs(nc - target.c));
        const ee = (nr - target.r) * (nr - target.r) + (nc - target.c) * (nc - target.c);
        if (dd < bestD || (dd === bestD && ee < bestE)) { best = { r: nr, c: nc }; bestD = dd; bestE = ee; }
      }
      if (best && bestD < cheb(unit, target)) return best;
      return null;
    }

    function moveToward(unit, target) {
      const step = findStep(unit, target);
      if (step) { unit.r = step.r; unit.c = step.c; }
    }

    function castSkill(caster, time) {
      const hero = HEROES[caster.heroId];
      if (!hero || !hero.skill) return false;
      const skill = hero.skill;
      const si = caster.star - 1;
      const val = (k) => skill.scale[k][si];
      const enemies = enemiesOf(caster);
      if (!enemies.length) return false;
      const color = SUBJECTS[hero.subject] ? SUBJECTS[hero.subject].color : '#fff';
      const emitSkill = (kind, extra) => {
        const ev = { type: 'skill', src: caster.uid, skill: skill.name, kind, color, srcPos: posOf(caster) };
        if (extra) Object.assign(ev, extra);
        emit(ev);
      };

      switch (caster.heroId) {
        case 'gaoju': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          magicDamage(caster, target, val('dmg'), time);
          if (target.alive) {
            target.atkDownPct = Math.max(time < target.atkDownUntil ? target.atkDownPct : 0, val('pct'));
            target.atkDownUntil = time + val('dur');
            emitStatus(target, '攻击降低');
          }
          break;
        }
        case 'gexiaofeng': {
          const pool = enemies.slice();
          for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
          const picks = pool.slice(0, Math.min(val('hits'), pool.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          for (const t of picks) magicDamage(caster, t, val('dmg'), time);
          break;
        }
        case 'yeqing': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          magicDamage(caster, target, val('dmg'), time);
          if (target.alive) {
            target.silenceUntil = Math.max(target.silenceUntil, time + val('dur'));
            emitStatus(target, '沉默');
          }
          break;
        }
        case 'limeng': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          const center = { r: target.r, c: target.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 1);
          emitSkill('aoe', { center: posOf(center), radius: 1, targets: victims.map(posOf) });
          for (const t of victims) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.asDownPct = Math.max(time < t.asDownUntil ? t.asDownPct : 0, val('asDown'));
              t.asDownUntil = time + val('dur');
              emitStatus(t, '攻速降低');
            }
          }
          break;
        }
        case 'biandongyan': {
          const allies = alliesOf(caster).slice().sort((a, b) => (a.hp / a.maxHp - b.hp / b.maxHp) || (a.uid < b.uid ? -1 : 1));
          const picks = allies.slice(0, 2);
          if (!picks.length) return false;
          emitSkill('heal', { targets: picks.map(posOf) });
          for (const t of picks) {
            const healAmt = Math.round(val('heal') * caster.ap * caster.skillMult);
            const before = t.hp;
            t.hp = Math.min(t.maxHp, t.hp + healAmt);
            const restored = Math.round(t.hp - before);
            if (restored > 0) {
              if (caster.stats) caster.stats.heal += restored;
              emit({ type: 'heal', uid: t.uid, r: t.r, c: t.c, amt: restored });
            }
            const shieldAmt = Math.round(val('shield') * caster.ap * caster.skillMult);
            t.shield = Math.max(t.shield || 0, shieldAmt);
            t.shieldUntil = time + 4;
            emit({ type: 'shield', uid: t.uid, r: t.r, c: t.c, amt: shieldAmt });
            emitStatus(t, '护盾');
          }
          break;
        }
        case 'wangwentao': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          const center = { r: target.r, c: target.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 1);
          emitSkill('aoe', { center: posOf(center), radius: 1, targets: victims.map(posOf) });
          for (const t of victims) if (t.alive) magicDamage(caster, t, val('dmg'), time);
          break;
        }
        case 'huzimo': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          magicDamage(caster, target, val('dmg'), time);
          const shieldAmt = Math.round(val('shield') * caster.ap * caster.skillMult);
          caster.shield = Math.max(caster.shield || 0, shieldAmt);
          caster.shieldUntil = time + 4;
          emit({ type: 'shield', uid: caster.uid, r: caster.r, c: caster.c, amt: shieldAmt });
          emitStatus(caster, '护盾');
          break;
        }
        case 'tanyong': {
          let target = null;
          for (const e of enemies) {
            if (!target || e.hp > target.hp || (e.hp === target.hp && e.uid < target.uid)) target = e;
          }
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          magicDamage(caster, target, val('dmg'), time);
          if (target.alive) {
            target.stunUntil = Math.max(target.stunUntil, time + val('dur'));
            emitStatus(target, '眩晕');
          }
          break;
        }
        case 'panyaping': {
          const picks = enemies.slice().sort((a, b) => (cheb(a, caster) - cheb(b, caster)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1)).slice(0, Math.min(val('hits'), enemies.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          let actual = 0;
          for (const t of picks) if (t.alive) actual += magicDamage(caster, t, val('dmg'), time);
          if (caster.alive && actual > 0) {
            const healAmt = Math.round(actual * val('pct') / 100);
            const before = caster.hp;
            caster.hp = Math.min(caster.maxHp, caster.hp + healAmt);
            const restored = Math.round(caster.hp - before);
            if (restored > 0) {
              if (caster.stats) caster.stats.heal += restored;
              emit({ type: 'heal', uid: caster.uid, r: caster.r, c: caster.c, amt: restored });
            }
            emitStatus(caster, '同化');
          }
          break;
        }
        case 'dingjiyang': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          const center = { r: target.r, c: target.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 1);
          emitSkill('aoe', { center: posOf(center), radius: 1, targets: victims.map(posOf) });
          for (const t of victims) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.atkDownPct = Math.max(time < t.atkDownUntil ? t.atkDownPct : 0, val('pct'));
              t.atkDownUntil = time + val('dur');
              emitStatus(t, '攻击降低');
            }
          }
          break;
        }
        case 'liuzhipeng': {
          const picks = enemies.slice().sort((a, b) => (cheb(a, caster) - cheb(b, caster)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1)).slice(0, Math.min(val('hits'), enemies.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          for (const t of picks) magicDamage(caster, t, val('dmg'), time);
          caster.asUpPct = val('asUp');
          caster.asUpUntil = time + val('dur');
          emitStatus(caster, '攻速提升');
          break;
        }
        case 'zouwen': {
          const picks = enemies.slice().sort((a, b) => (cheb(a, caster) - cheb(b, caster)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1)).slice(0, Math.min(val('hits'), enemies.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          for (const t of picks) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.mana = Math.max(0, (t.mana || 0) - val('mana'));
              emitStatus(t, '法力削减');
            }
          }
          break;
        }
        case 'shaoxinning': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          const center = { r: target.r, c: target.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 1);
          emitSkill('aoe', { center: posOf(center), radius: 1, targets: victims.map(posOf) });
          for (const t of victims) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.silenceUntil = Math.max(t.silenceUntil, time + val('dur'));
              emitStatus(t, '沉默');
            }
          }
          break;
        }
        case 'linyong': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          const raw = effectiveAtk(caster, time) * val('pct') / 100;
          physicalDamage(caster, target, raw, time);
          if (target.alive) {
            target.stunUntil = Math.max(target.stunUntil, time + val('dur'));
            emitStatus(target, '眩晕');
          }
          break;
        }
        case 'liuyiming': {
          const target = enemies.filter((e) => e.alive).sort((a, b) => (a.hp - b.hp) || (cheb(a, caster) - cheb(b, caster)) || (a.uid < b.uid ? -1 : 1))[0];
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          physicalDamage(caster, target, effectiveAtk(caster, time) * val('pct') / 100, time);
          if (target.alive) {
            target.atkDownPct = Math.max(time < target.atkDownUntil ? target.atkDownPct : 0, val('down'));
            target.atkDownUntil = time + val('dur');
            emitStatus(target, '攻击降低');
          }
          break;
        }
        case 'zhangmingzhe': {
          const chain = [];
          const first = nearestEnemy(caster);
          if (!first) return false;
          chain.push(first);
          while (chain.length < 3) {
            const last = chain[chain.length - 1];
            const pool = enemies.filter((e) => e.alive && chain.indexOf(e) < 0);
            if (!pool.length) break;
            pool.sort((a, b) => (cheb(a, last) - cheb(b, last)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1));
            chain.push(pool[0]);
          }
          emitSkill('chain', { targets: chain.map(posOf) });
          const dmgs = [val('d1'), val('d2'), val('d3')];
          for (let i = 0; i < chain.length; i++) if (chain[i].alive) magicDamage(caster, chain[i], dmgs[i], time);
          if (chain[0].alive) {
            chain[0].stunUntil = Math.max(chain[0].stunUntil, time + val('dur'));
            emitStatus(chain[0], '眩晕');
          }
          break;
        }
        case 'fandenglin': {
          const picks = enemies.slice().sort((a, b) => (cheb(a, caster) - cheb(b, caster)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1)).slice(0, Math.min(val('hits'), enemies.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          for (const t of picks) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.asDownPct = Math.max(time < t.asDownUntil ? t.asDownPct : 0, val('asDown'));
              t.asDownUntil = time + val('dur');
              emitStatus(t, '攻速降低');
            }
          }
          break;
        }
        case 'nanyang': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          magicDamage(caster, target, val('dmg'), time);
          if (target.alive) {
            target.asDownPct = Math.max(time < target.asDownUntil ? target.asDownPct : 0, val('asDown'));
            target.asDownUntil = time + val('dur');
            emitStatus(target, '攻速降低');
          }
          break;
        }
        case 'xuran': {
          const picks = enemies.slice().sort((a, b) => (cheb(a, caster) - cheb(b, caster)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1)).slice(0, Math.min(val('hits'), enemies.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          for (const t of picks) if (t.alive) magicDamage(caster, t, val('dmg'), time);
          break;
        }
        case 'chenkai': {
          const target = nearestEnemy(caster);
          if (!target) return false;
          const center = { r: target.r, c: target.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 1);
          emitSkill('aoe', { center: posOf(center), radius: 1, targets: victims.map(posOf) });
          for (const t of victims) if (t.alive) magicDamage(caster, t, val('dmg'), time);
          break;
        }
        case 'yangkun': {
          const picks = enemies.slice().sort((a, b) => (cheb(a, caster) - cheb(b, caster)) || (a.hp - b.hp) || (a.uid < b.uid ? -1 : 1)).slice(0, Math.min(val('hits'), enemies.length));
          emitSkill('multi', { targets: picks.map(posOf) });
          for (const t of picks) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.asDownPct = Math.max(time < t.asDownUntil ? t.asDownPct : 0, val('asDown'));
              t.asDownUntil = time + val('dur');
              emitStatus(t, '攻速降低');
            }
          }
          break;
        }
        case 'chenmengwei': {
          // 因材施教：单体高伤 + 攻击降低 + 沉默 + 为残血友方加护盾
          const target = nearestEnemy(caster);
          if (!target) return false;
          emitSkill('single', { targets: [posOf(target)] });
          magicDamage(caster, target, val('dmg'), time);
          if (target.alive) {
            target.atkDownPct = Math.max(time < target.atkDownUntil ? target.atkDownPct : 0, val('pct'));
            target.atkDownUntil = time + 4;
            target.silenceUntil = Math.max(target.silenceUntil, time + val('dur'));
            emitStatus(target, '攻击降低');
            emitStatus(target, '沉默');
          }
          const allies = alliesOf(caster).slice().sort((a, b) => (a.hp / a.maxHp - b.hp / b.maxHp) || (a.uid < b.uid ? -1 : 1));
          const ally = allies[0];
          if (ally) {
            const shieldAmt = Math.round(val('shield') * caster.ap * caster.skillMult);
            ally.shield = Math.max(ally.shield || 0, shieldAmt);
            ally.shieldUntil = time + 4;
            emit({ type: 'shield', uid: ally.uid, r: ally.r, c: ally.c, amt: shieldAmt });
            emitStatus(ally, '护盾');
          }
          break;
        }
        case 'zhangdie': {
          let best = null, bestCount = -1, bestDist = Infinity;
          for (const e of enemies) {
            let count = 0;
            for (const o of enemies) if (cheb(e, o) <= 2) count++;
            const d = cheb(e, caster);
            if (count > bestCount || (count === bestCount && d < bestDist)) { best = e; bestCount = count; bestDist = d; }
          }
          if (!best) return false;
          const center = { r: best.r, c: best.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 2);
          emitSkill('aoe', { center: posOf(center), radius: 2, targets: victims.map(posOf) });
          for (const t of victims) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.stunUntil = Math.max(t.stunUntil, time + val('dur'));
              emitStatus(t, '眩晕');
            }
          }
          break;
        }
        case 'wangjuncheng':
        case 'dingfeng': {
          let best = null, bestCount = -1, bestDist = Infinity;
          for (const e of enemies) {
            let count = 0;
            for (const o of enemies) if (cheb(e, o) <= 2) count++;
            const d = cheb(e, caster);
            if (count > bestCount || (count === bestCount && d < bestDist)) { best = e; bestCount = count; bestDist = d; }
          }
          if (!best) return false;
          const center = { r: best.r, c: best.c };
          const victims = enemies.filter((e) => cheb(center, e) <= 2);
          emitSkill('aoe', { center: posOf(center), radius: 2, targets: victims.map(posOf) });
          for (const t of victims) {
            if (!t.alive) continue;
            magicDamage(caster, t, val('dmg'), time);
            if (t.alive) {
              t.stunUntil = Math.max(t.stunUntil, time + val('dur'));
              emitStatus(t, '眩晕');
            }
          }
          break;
        }
        default:
          return false;
      }
      return true;
    }

    // ---------- 主循环 ----------
    for (let tick = 1; tick <= MAX_TICKS; tick++) {
      simTime = tick * (TICK_MS / 1000);
      const dt = TICK_MS / 1000;
      // 冷却与到期状态
      for (const u of units) {
        if (!u.alive) continue;
        u.atkCd = Math.max(0, u.atkCd - dt);
        u.moveCd = Math.max(0, u.moveCd - dt);
        if (u.shield > 0 && simTime >= u.shieldUntil - 1e-9) u.shield = 0;
        if (u.atkDownPct > 0 && simTime >= u.atkDownUntil - 1e-9) u.atkDownPct = 0;
        if (u.asDownPct > 0 && simTime >= u.asDownUntil - 1e-9) u.asDownPct = 0;
        if (u.asUpPct > 0 && simTime >= u.asUpUntil - 1e-9) u.asUpPct = 0;
      }
      // 羁绊/装备回血：每 0.1s 结算一次，约每秒向客户端上报一次治疗数字
      for (const u of units) {
        if (!u.alive || !(u.regenPct > 0) || u.hp >= u.maxHp) continue;
        const before = u.hp;
        u.hp = Math.min(u.maxHp, u.hp + u.maxHp * (u.regenPct / 100) * dt);
        if (u.stats) u.stats.heal += (u.hp - before);
        u._regenAcc = (u._regenAcc || 0) + (u.hp - before);
        if (tick % 10 === 0 && u._regenAcc >= 1) {
          const amt = Math.round(u._regenAcc);
          u._regenAcc = 0;
          if (amt > 0) emit({ type: 'regen', uid: u.uid, r: u.r, c: u.c, amt });
        }
      }
      for (const u of units) {
        if (!u.alive) continue;
        if (simTime < u.stunUntil - 1e-9) continue;
        if (u.mana >= u.maxMana - 1e-9 && simTime >= u.silenceUntil - 1e-9) {
          currentActor = u;
          const cast = castSkill(u, simTime);
          currentActor = null;
          if (cast) {
            u.mana = 0;
            flushDingfeng(u);
            continue;
          }
          u._dingfengPending = 0;
        }
        const target = nearestEnemy(u);
        if (!target) continue;
        const dist = cheb(u, target);
        if (dist <= u.range) {
          if (u.atkCd <= 1e-9) {
            currentActor = u;
            basicAttack(u, target, simTime);
            currentActor = null;
            flushDingfeng(u);
          }
        } else if (u.moveCd <= 1e-9) {
          moveToward(u, target);
          u.moveCd = u.moveInterval;
        }
      }
      const ended = aliveSideCount(0) === 0 || aliveSideCount(1) === 0 || tick === MAX_TICKS;
      if (tick % FRAME_STEP === 0 || ended) frames.push(snapshot(Math.round(simTime * 1000)));
      if (ended) { endTick = tick; break; }
    }

    a0 = aliveSideCount(0); a1 = aliveSideCount(1);
    let winner = null, timedOut = false;
    if (a0 > 0 && a1 === 0) winner = 0;
    else if (a1 > 0 && a0 === 0) winner = 1;
    else if (a0 > 0 && a1 > 0) {
      timedOut = true;
      let s0 = 0, s1 = 0, m0 = 0, m1 = 0;
      for (const u of units) {
        if (!u.alive) continue;
        if (u.side === 0) { s0 += u.hp + (u.shield || 0); m0 += u.maxHp; }
        else { s1 += u.hp + (u.shield || 0); m1 += u.maxHp; }
      }
      const r0 = m0 > 0 ? s0 / m0 : 0, r1 = m1 > 0 ? s1 / m1 : 0;
      if (Math.abs(r0 - r1) > 0.001) winner = r0 > r1 ? 0 : 1;
    }

    return {
      seed, round,
      durationMs: Math.max(800, endTick * TICK_MS),
      frames, events, meta, winner, timedOut, stats: statsOf(),
      survivors: units.filter((u) => u.alive).map((u) => ({ side: u.side, uid: u.uid, heroId: u.heroId, star: u.star, clone: !!u.isClone }))
    };
  }

  // 星级对应的出售价格（按投入原价返还；正常 3 张升星、快速 2 张升星）
  function sellValue(heroId, star, copiesNeeded) {
    const hero = HEROES[heroId];
    if (!hero) return 0;
    const base = needCopies(copiesNeeded);
    const copies = Math.pow(base, (star || 1) - 1);
    return hero.cost * copies;
  }

  return {
    // 常量
    TICK_MS, FRAME_STEP, MAX_TICKS, MAX_LEVEL, START_LEVEL, START_GOLD, START_HP,
    BENCH_SIZE, MAX_BOOKS, MAX_BOOKS_PER_UNIT, BOARD_ROWS, BOARD_COLS, XP_NEEDED, SHOP_ODDS, WIN_BONUS_GOLD, WIN_STREAK_EXTRA_GOLD, SUBJECTS, HEROES, HERO_ORDER, TRAITS, BOOKS, MODES,
    // 数据查询
    getHero, purchaseBlockReason, getTrait, getBook, skillText, baseStatsAtStar, xpNeeded, gainXp, streakBonus, calcIncome,
    getShopOdds, rollShop, sellValue, normalizeMode, getMode, needCopies, rollEquipmentOffers,
    // 羁绊 / 装备
    computeSynergy, effectiveClassesFor, majorityClass, sixBondCount, computeBookMods, unitBookIds, buildTeacherContext,
    // 单位/布阵
    cloneUnits, boardUnitsOf, benchUnitsOf, findUnit, unitPower, combineUnits, acquireUnit, wouldUpgrade,
    autoArrange, fillBoard,
    // 战斗
    buildTeamForBattle, simulateBattle
  };
});
