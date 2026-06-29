/**
 * Developer Mode for Moonlight Scene
 * Press '9' to toggle. Full camera control, model placement, parameter tuning, save/load plans.
 */
(function() {
  'use strict';

  var T = null, scene = null, cfg = null, camera = null, moonRenderer = null, scrollCtrl = null;
  var devMode = false;
  var devPanel = null;
  var setupDone = false;
  var pendingToggle = false;

  // Wait for scene globals to be ready
  function initWhenReady(retries) {
    retries = retries || 0;
    if (window.__moonScene && window.__moonTHREE && window.__moonBuiltConfig) {
      T = window.__moonTHREE;
      scene = window.__moonScene;
      cfg = window.__moonBuiltConfig;
      camera = window.__moonCamera;
      moonRenderer = window.__moonRenderer;
      scrollCtrl = window.__moonScrollController;
      setup();
    } else if (retries < 200) {
      setTimeout(function() { initWhenReady(retries + 1); }, 50);
    } else {
      console.error('[DevMode] 场景10秒后仍未就绪');
    }
  }

  // ============ State ============
  var placedModels = [];
  var placedLights = [];
  var selectedModel = null;
  var nextModelId = 1;
  var nextLightId = 1;
  var modelLibrary = [];
  var loadedModelCache = {};
  var selectionBox = null;
  var idLabel = null;    // floating ID sprite above selected object
  var idLabelCanvas = null;

  // ============ Front/Back Deformation System ============
  var deformAnimations = [];           // 正在动画中的模型列表
  var DEFORM_DEFAULT_DURATION = 0.8;   // 默认动画时长（秒）

  // 缓动函数：easeInOutCubic
  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  // ============ Undo System ============
  var undoStack = [];
  var UNDO_MAX = 50;

  function pushUndo(action) {
    undoStack.push(action);
    if (undoStack.length > UNDO_MAX) undoStack.shift();
  }

  function snapshotEntry(entry) {
    if (!entry || !entry.mesh) return null;
    return {
      id: entry.id,
      type: entry.type,
      pos: entry.mesh.position.clone(),
      rot: entry.mesh.rotation.clone(),
      scale: entry.mesh.scale.clone(),
    };
  }

  function restoreSnapshot(entry, snap) {
    if (!entry || !entry.mesh || !snap) return;
    entry.mesh.position.copy(snap.pos);
    entry.mesh.rotation.copy(snap.rot);
    entry.mesh.scale.copy(snap.scale);
    if (entry.type === 'light') updateLightTarget(entry);
  }

  function performUndo() {
    if (undoStack.length === 0) { showToast('没有可撤回的操作', 'info'); return; }
    var action = undoStack.pop();
    if (!action) return;

    if (action.type === 'delete') {
      // Re-add the deleted mesh and entry
      if (action.meshData && action.meshData.mesh) {
        scene.add(action.meshData.mesh);
        if (action.meshData.type === 'light') {
          placedLights.push(action.meshData.entry);
          if (action.meshData.entry.light && action.meshData.entry.light.target) {
            scene.add(action.meshData.entry.light.target);
          }
        } else {
          placedModels.push(action.meshData.entry);
        }
        selectByEntry(action.meshData.entry);
        showToast('已撤回删除: ' + action.meshData.entry.id, 'info');
      }
    } else if (action.type === 'clone') {
      // Remove the cloned object
      var found = null;
      for (var i = 0; i < placedModels.length; i++) {
        if (placedModels[i].id === action.cloneId) { found = placedModels[i]; break; }
      }
      if (found) {
        if (found.mesh && found.mesh.parent) found.mesh.parent.remove(found.mesh);
        var idx = placedModels.indexOf(found);
        if (idx >= 0) placedModels.splice(idx, 1);
        deselectModel();
        showToast('已撤回克隆: ' + action.cloneId, 'info');
      }
    } else if (action.type === 'transform') {
      // Restore previous transform
      var ent = null;
      for (var i = 0; i < placedModels.length; i++) {
        if (placedModels[i].id === action.id) { ent = placedModels[i]; break; }
      }
      if (!ent) {
        for (var i = 0; i < placedLights.length; i++) {
          if (placedLights[i].id === action.id) { ent = placedLights[i]; break; }
        }
      }
      if (ent && action.prev) {
        restoreSnapshot(ent, action.prev);
        selectByEntry(ent);
        updateSelectionBox();
        updateTransformPanel();
        showToast('已撤回变换: ' + action.id, 'info');
      }
    }
    updatePlacedModelsList();
  }

  // ============ Deformation Functions ============

  // 设置变形的正面状态
  function setDeformFront(entry) {
    if (!entry || !entry.mesh) return false;
    if (!entry._deform) entry._deform = { front: null, back: null, state: 'front', animating: false, progress: 0, duration: DEFORM_DEFAULT_DURATION };
    entry._deform.front = {
      pos: entry.mesh.position.clone(),
      rot: entry.mesh.rotation.clone(),
      scale: entry.mesh.scale.clone()
    };
    if (!entry._deform.state || entry._deform.state === 'none') entry._deform.state = 'front';
    updateTransformPanel();
    return true;
  }

  // 设置变形的背面状态
  function setDeformBack(entry) {
    if (!entry || !entry.mesh) return false;
    if (!entry._deform) entry._deform = { front: null, back: null, state: 'back', animating: false, progress: 0, duration: DEFORM_DEFAULT_DURATION };
    entry._deform.back = {
      pos: entry.mesh.position.clone(),
      rot: entry.mesh.rotation.clone(),
      scale: entry.mesh.scale.clone()
    };
    updateTransformPanel();
    return true;
  }

  // 清除变形数据
  function clearDeform(entry) {
    if (!entry) return false;
    entry._deform = null;
    updateTransformPanel();
    return true;
  }

  // 获取变形状态描述
  function getDeformStatusText(entry) {
    if (!entry || !entry._deform) return '变形: 未设置';
    var d = entry._deform;
    var hasFront = !!d.front;
    var hasBack = !!d.back;
    if (hasFront && hasBack) return '变形: 已就绪 ✓';
    if (hasFront && !hasBack) return '变形: 仅正面';
    if (!hasFront && hasBack) return '变形: 仅背面';
    return '变形: 未设置';
  }

  // 获取变形状态颜色
  function getDeformStatusColor(entry) {
    if (!entry || !entry._deform) return '#556';
    var d = entry._deform;
    if (d.front && d.back) return '#0f8';       // 绿色: 已就绪
    if (d.front && !d.back) return '#aa0';       // 黄色: 仅正面
    if (!d.front && d.back) return '#08f';       // 蓝色: 仅背面
    return '#556';
  }

  // 启动单个模型的变形动画
  function triggerDeformEntry(entry, targetState) {
    if (!entry || !entry._deform) return false;
    var d = entry._deform;
    var target = targetState === 'front' ? d.front : d.back;
    if (!target) return false;
    if (d.animating) return false;

    // 保存起始状态
    d._startPos = entry.mesh.position.clone();
    d._startRot = entry.mesh.rotation.clone();
    d._startScale = entry.mesh.scale.clone();
    d.animating = true;
    d.progress = 0;
    d._targetState = targetState;
    d._startTime = null;

    // 加入动画列表
    if (deformAnimations.indexOf(entry) === -1) {
      deformAnimations.push(entry);
    }
    ensureDevTick();
    return true;
  }

  // 批量触发: 所有有变形数据的模型翻转到目标状态
  function triggerDeformGroup(targetState) {
    var count = 0;
    for (var i = 0; i < placedModels.length; i++) {
      var m = placedModels[i];
      if (m._deform) {
        if (triggerDeformEntry(m, targetState)) count++;
      }
    }
    if (count > 0) {
      ensureDevTick();
      if (targetState === 'front') {
        showToast('变形恢复: ' + count + ' 个模型回到正面', 'info');
      } else {
        showToast('变形翻转: ' + count + ' 个模型翻转到背面', 'success');
      }
    }
  }

  // 切换变形状态 (正面↔背面), 用于点击已放置模型时
  function toggleDeformEntry(entry) {
    if (!entry || !entry._deform) return false;
    var currentState = entry._deform.state || 'front';
    var target = currentState === 'front' ? 'back' : 'front';
    return triggerDeformEntry(entry, target);
  }

  // 每帧更新所有变形动画
  function updateDeformAnimations(dt) {
    if (deformAnimations.length === 0) return;
    var finished = [];
    for (var i = 0; i < deformAnimations.length; i++) {
      var entry = deformAnimations[i];
      var d = entry._deform;
      if (!d || !d.animating) {
        finished.push(i);
        continue;
      }

      var now = performance.now() / 1000;
      if (d._startTime === null) d._startTime = now;
      var elapsed = now - d._startTime;
      var duration = d.duration || DEFORM_DEFAULT_DURATION;
      d.progress = Math.min(1, elapsed / duration);
      var t = easeInOutCubic(d.progress);

      var target = d._targetState === 'front' ? d.front : d.back;

      // 插值位置
      entry.mesh.position.lerpVectors(d._startPos, target.pos, t);
      // 插值旋转 (欧拉角线性插值)
      entry.mesh.rotation.x = d._startRot.x + (target.rot.x - d._startRot.x) * t;
      entry.mesh.rotation.y = d._startRot.y + (target.rot.y - d._startRot.y) * t;
      entry.mesh.rotation.z = d._startRot.z + (target.rot.z - d._startRot.z) * t;
      // 插值缩放
      var s = d._startScale.x + (target.scale.x - d._startScale.x) * t;
      entry.mesh.scale.setScalar(s);

      if (entry.type === 'light') updateLightTarget(entry);

      if (d.progress >= 1) {
        // 动画完成, 精确设置到目标
        entry.mesh.position.copy(target.pos);
        entry.mesh.rotation.copy(target.rot);
        entry.mesh.scale.copy(target.scale);
        d.animating = false;
        d.progress = 1;
        d.state = d._targetState;
        finished.push(i);
        if (entry.type === 'light') updateLightTarget(entry);
        if (entry === selectedModel) {
          updateSelectionBox();
          updateTransformPanelValues();
        }
      }
    }
    // 移除已完成的动画
    for (var j = finished.length - 1; j >= 0; j--) {
      deformAnimations.splice(finished[j], 1);
    }
    // 更新选中模型的UI
    if (selectedModel && selectedModel._deform && selectedModel._deform.animating) {
      updateSelectionBox();
    }
  }

  // Chinese category name mapping
  var CATEGORY_CN = {
    'Industrial': '工业', 'Game Assets': '游戏资产', 'Sci-Fi': '科幻',
    'Home': '家居', 'Office': '办公室', 'Plants': '植物', 'Trees': '树木',
    'Furniture': '家具', 'Apartment': '公寓', 'Buildings': '建筑', 'City': '城市',
    'House': '房屋', 'Factory': '工厂', 'Other': '其他',
    '自建模型': '自建模型'
  };
  function translateCategory(cat) { return CATEGORY_CN[cat] || cat; }
  // Chinese model name translation — auto-generated from model_manifest.json
  var MODEL_NAME_CN = {
    "2P Duct Pipe": "双口管道",
    "2P Sloped Duct Pipe": "双口斜管道",
    "687": "建筑687",
    "A E S T H E T I C": "美学装饰",
    "ATM": "自动取款机",
    "Ac Stacked": "堆叠空调",
    "Acoustic Guitar": "原声吉他",
    "Adjustable Desk": "升降桌",
    "Air Conditioner": "空调",
    "Air Conditioner-0MdE89Ijtt": "空调(变体)",
    "Air Vent": "通风口",
    "Air conditioner": "空调",
    "Alarm Clock": "闹钟",
    "Analog clock": "模拟时钟",
    "Antenna": "天线",
    "Antenna-OuHQCigiUR": "天线(变体)",
    "Apartment building": "公寓楼",
    "Armchair": "扶手椅",
    "Art Gallery": "美术馆",
    "Attic fan": "阁楼风扇",
    "Autumn Tree": "秋树",
    "Axe Stone": "石斧",
    "Backpack": "背包",
    "Bakery": "面包店",
    "Bakery-d9J1yq_vg5X": "面包店(变体)",
    "Ballpark": "棒球场",
    "Ballpark-45Ez39JSdz6": "棒球场(变体)",
    "Bamboo": "竹子",
    "Bamboo Mid": "中竹子",
    "Bamboo-xBPj13w3JQ": "竹子(变体)",
    "Bank": "银行",
    "Bar": "酒吧",
    "Barbecue": "烧烤架",
    "Baseball Bat": "棒球棍",
    "Basic chain": "基础链条",
    "Bathroom": "浴室",
    "Bathroom Sink": "洗手台",
    "Bathroom Toilet Paper": "卫生纸",
    "Bathtub": "浴缸",
    "Bed": "床",
    "Bed Bunk": "双层床",
    "Bed Double": "双人床",
    "Bed Double-BuRay4fVFr": "双人床(变体)",
    "Bed Single": "单人床",
    "Bedroll": "睡袋",
    "Bedroom": "卧室",
    "Bell Flower": "风铃花",
    "Bench": "长椅",
    "Bench-5c0XBtFI9C2": "长椅(变体1)",
    "Bench-6HQPOMqyQTv": "长椅(变体2)",
    "Bicycle": "自行车",
    "Big Crystal": "大水晶",
    "Big Tree": "大树",
    "Billboard": "广告牌",
    "Billboard-2Kl87jaGQEB": "广告牌(变体1)",
    "Billboard-70eZ1ed42Zy": "广告牌(变体2)",
    "Billboard-fRlaAsoTE-3": "广告牌(变体3)",
    "Binder": "活页夹",
    "Bins": "垃圾桶",
    "Bird House": "鸟屋",
    "Bismarck palm tree": "俾斯麦棕榈树",
    "Blank Picture Frame": "空白相框",
    "Blank block": "空白方块",
    "Blankets": "毯子",
    "Book": "书",
    "Book Stack": "书堆",
    "Bookcase": "书柜",
    "Books": "书",
    "Bookshelf": "书架",
    "Bookshelf-9NZBndzMCRo": "书架(变体)",
    "Brick Block": "砖块",
    "Brick Wall Piece": "砖墙块",
    "Brick wall": "砖墙",
    "Bridge": "桥",
    "Briefcase": "公文包",
    "Bromeliad": "凤梨科植物",
    "Brush": "刷子",
    "Building": "建筑",
    "Building 4": "建筑4",
    "Bulb Flower": "球茎花",
    "Bunk Bed": "双层床",
    "Bus": "巴士",
    "Bush": "灌木丛",
    "Bushes": "灌木丛",
    "Button": "按钮",
    "CCTV Camera": "监控摄像头",
    "Cabinet": "柜子",
    "Cabinet Bed Drawer Tabl": "柜床抽屉桌",
    "Cable": "电缆",
    "Cable Long": "长电缆",
    "Cactus": "仙人掌",
    "Cactus Flowers": "仙人掌花",
    "Cactus-fr1vXosiRgr": "仙人掌(变体1)",
    "Cactus-fu1amh1xdGK": "仙人掌(变体2)",
    "Caldron": "大锅",
    "Calendar": "日历",
    "Calendar-8GqQAqxi3qk": "日历(变体)",
    "Camping Asset Collection": "露营资产合集",
    "Can Fridge": "罐装冰箱",
    "Candlestick": "烛台",
    "Canopy": "天篷",
    "Car": "汽车",
    "Caravan": "房车",
    "Cardboard Box": "纸箱",
    "Cardboard Boxes": "纸箱堆",
    "Cardboard Boxes-pMdXdrUHvX": "纸箱堆(变体)",
    "Carry-on Luggage": "登机行李箱",
    "Cat": "猫",
    "Cattail": "香蒲",
    "Cattail-9vCk81sIPve": "香蒲(变体)",
    "Ceiling Fan": "吊扇",
    "Ceiling Lamp": "吊灯",
    "Ceiling Light": "吸顶灯",
    "Chair": "椅子",
    "Chair-1MFMOaz3zqe": "椅子(变体)",
    "Chair-3ST0yaOUNJ": "椅子(变体)",
    "ChairC": "椅子C",
    "Chandelier": "吊灯",
    "Chapel": "小教堂",
    "Cheese Block": "奶酪块",
    "Chest Open": "打开的箱子",
    "Chick": "小鸡",
    "Chicken": "鸡",
    "Chimney": "烟囱",
    "Chips": "薯片",
    "Church": "教堂",
    "Cinema": "电影院",
    "Cinema-c-5balfj4bu": "电影院(变体)",
    "City Building with Roof Garden": "带屋顶花园的城市建筑",
    "Clock": "钟",
    "Closed Umbrella": "收起的伞",
    "Closet": "衣柜",
    "Clothes hanger": "衣架",
    "Club": "俱乐部",
    "Coal Block": "煤块",
    "Coat Rack": "衣帽架",
    "Coat rack": "衣帽架",
    "Coffee Shop": "咖啡店",
    "Coffee Table": "咖啡桌",
    "Coffee cup": "咖啡杯",
    "Coliseum": "竞技场",
    "Collectible Board": "收集面板",
    "Collectible Gear": "收集齿轮",
    "Comb": "梳子",
    "Computer": "电脑",
    "Computer Large": "大型电脑",
    "Computer Screen": "电脑屏幕",
    "Computer mouse": "电脑鼠标",
    "Corn": "玉米",
    "Corner Duct Pipe": "转角管道",
    "Couch": "沙发",
    "Couch Large": "大沙发",
    "Couch Medium": "中沙发",
    "Couch Small": "小沙发",
    "Couch Small-ZOPP3KzNIk": "小沙发(变体)",
    "Couch _ Wide": "宽沙发",
    "Couch-0lqxIR-BUrn": "沙发(变体1)",
    "Couch-33rYrxjRX5g": "沙发(变体2)",
    "Couch-obMPe0AheB": "沙发(变体3)",
    "Crate": "板条箱",
    "Crushed Soda Can": "压扁的易拉罐",
    "Crystal": "水晶",
    "Crystal Block": "水晶块",
    "Cube Guy Character": "方块人角色(男)",
    "Cube Woman Character": "方块人角色(女)",
    "Cup": "杯子",
    "Cup Of Tea": "茶杯",
    "Curtains Double": "双层窗帘",
    "Cushions": "靠垫",
    "Cyberpunk Platform": "赛博朋克平台",
    "Cyberpunk Platform-J3AJSwqmBJ": "赛博朋克平台(变体1)",
    "Cyberpunk Platform-ctQ5CDmraQ": "赛博朋克平台(变体2)",
    "Cyberpunk Platform-dHymLbsOMY": "赛博朋克平台(变体3)",
    "Cyberpunk Signs": "赛博朋克标志",
    "Damaged Couch": "破损沙发",
    "Dartboard": "飞镖靶",
    "Darts": "飞镖",
    "Dead Tree": "枯树",
    "Dead Tree-4E3IOActVF": "枯树(变体1)",
    "Dead Tree-9dGXS7GrWc": "枯树(变体2)",
    "Delonix Flower": "凤凰花",
    "Demon": "恶魔",
    "Desert bloom": "沙漠花",
    "Desert lily": "沙漠百合",
    "Desert marigold": "沙漠金盏花",
    "Desk": "书桌",
    "Desk Fan": "台扇",
    "Desk Lamp": "台灯",
    "Desk Toy": "桌面玩具",
    "Desk-7ban171PzCS": "书桌(变体1)",
    "Desk-EtJlOllzbf": "书桌(变体2)",
    "Desk-ISpMh81QGq": "书桌(变体3)",
    "Desk-V86Go2rlnq": "书桌(变体4)",
    "Diamond Axe": "钻石斧",
    "Diamond Block": "钻石块",
    "Diamond Pickaxe": "钻石镐",
    "Diamond Shovel": "钻石锹",
    "Diner": "小餐馆",
    "Dining Set": "餐桌套装",
    "Dining Set-9vaShH-8h_Q": "餐桌套装(变体1)",
    "Dining Set-emZBrrhot73": "餐桌套装(变体2)",
    "Dining car": "餐车",
    "Dirt Block": "泥土块",
    "Dishwasher": "洗碗机",
    "Dodge Charger": "道奇充电器",
    "Dog": "狗",
    "Doll": "玩偶",
    "Door": "门",
    "Door Double": "双开门",
    "Door-8it1hH1oRu": "门(变体1)",
    "Door-JuTzNjtD54": "门(变体3)",
    "Door-KGt4ztcKrM": "门(变体4)",
    "Door-LI93WgnjyS": "门(变体5)",
    "Door-MSIuI2jpqb": "门(变体6)",
    "Door-atrxVW0q9N": "门(变体2)",
    "Door-xuFNaNLzfE": "门(变体7)",
    "Doorway": "门洞",
    "Doorway Front": "前门洞",
    "Doorway Open": "敞开的门洞",
    "Doric Greek Column": "多立克希腊柱",
    "Double Bed": "双人床",
    "Drafting Table": "绘图桌",
    "Drawer": "抽屉",
    "Dresser": "梳妆台",
    "Drill": "电钻",
    "Drill-bhOpjMLGCVp": "电钻(变体)",
    "Drum Set": "架子鼓",
    "Drumkit": "架子鼓",
    "Dryer": "烘干机",
    "Dual Monitors on sit-stand arm": "双屏显示器支架",
    "Duct Pipe": "管道",
    "Duct Supply Register": "管道送风口",
    "Dumbbell": "哑铃",
    "Electric Oven": "电烤箱",
    "Electrical outlet": "电源插座",
    "Elevator": "电梯",
    "Elven Bed": "精灵床",
    "Empty Box": "空盒子",
    "End Table": "边桌",
    "Etch a Sketch": "蚀刻素描板",
    "Factory": "工厂",
    "Fence": "围栏",
    "Fence Center": "栅栏中心",
    "Fence Corner": "栅栏转角",
    "Fence End": "栅栏末端",
    "Fence T": "T型栅栏",
    "Ferris wheel": "摩天轮",
    "Field of corn": "玉米田",
    "Field of wheat": "麦田",
    "File Cabinet": "文件柜",
    "Fire Exit Sign": "消防出口标志",
    "Fire Exit Sign-0ywPpb36cyK": "消防出口标志(变体)",
    "Fire Extinguisher": "灭火器",
    "Fire hydrant": "消防栓",
    "Fireplace": "壁炉",
    "Floor": "地板",
    "Flower1": "花1",
    "Flowers": "花",
    "Flowers-0mxlGKYE9P": "花(变体)",
    "Flute": "长笛",
    "Fountain": "喷泉",
    "Fruit Bowl": "水果碗",
    "Frying Pan": "煎锅",
    "Future City": "未来城市",
    "Gallery": "画廊",
    "Garage + Workshop": "车库+工作间",
    "Garden": "花园",
    "Gas Station": "加油站",
    "Gate": "大门",
    "Gate-9cZfjTYRbiM": "大门(变体)",
    "Giant": "巨人",
    "Globe": "地球仪",
    "Glue": "胶水",
    "Goblin": "哥布林",
    "Gold Axe": "金斧",
    "Gold Sword": "金剑",
    "Grandfathers Clock": "落地钟",
    "Grass": "草",
    "Grass Block": "草方块",
    "Grass Small": "小草",
    "Green Succulent": "绿色多肉",
    "Grey Bricks": "灰砖",
    "Guitar": "吉他",
    "Guitar Amp": "吉他音箱",
    "Gym": "健身房",
    "Haanning Basement stairs": "Haanning地下室楼梯",
    "Hair Dryer": "吹风机",
    "Hamburger": "汉堡",
    "Hammer": "锤子",
    "Hand Rake": "手耙",
    "Hand Saw": "手锯",
    "Headphones": "耳机",
    "Hedgehog": "刺猬",
    "High Fidelity Room v0.1": "高保真房间v0.1",
    "Hoe": "锄头",
    "Home Theater": "家庭影院",
    "Horse": "马",
    "Hose wheel": "水管轮",
    "Hotel": "酒店",
    "Houseplant": "室内植物",
    "Houseplant-VtJh4Irl4w": "室内植物(变体1)",
    "Houseplant-bfLOqIV5uP": "室内植物(变体2)",
    "Houseplant-e9oRt-Ct6js": "室内植物(变体3)",
    "I really like to stack things": "我喜欢堆东西",
    "Ice Block": "冰块",
    "Japanese Train Station Bench": "日式火车站长椅",
    "Jar": "罐子",
    "Jeep": "吉普车",
    "Key": "钥匙",
    "Key-bg6e1lfNsO": "钥匙(变体1)",
    "Key-h5nke04hRD": "钥匙(变体2)",
    "Keyboard": "键盘",
    "Keyboard-fOy2zvPJAj-": "键盘(变体)",
    "Kitchen": "厨房",
    "Kitchen Fridge Large": "大厨房冰箱",
    "Kitchen Stove": "厨房炉灶",
    "Kitchen Table": "厨房桌子",
    "Kitchen-7J_ua1Ho1Gt": "厨房(变体1)",
    "Kitchen-b90F1JhGrA4": "厨房(变体2)",
    "L Couch": "L型沙发",
    "Ladder": "梯子",
    "Lamp": "灯",
    "Lamp With Shade": "灯罩台灯",
    "Laptop": "笔记本电脑",
    "Laptop bag": "笔记本包",
    "Large Building": "大型建筑",
    "Large Building-3IhrYZp6tP": "大型建筑(变体1)",
    "Large Building-sxXonOmtct": "大型建筑(变体2)",
    "Large Yucca": "大丝兰",
    "Lever": "控制杆",
    "Lifeguard Tower": "救生员塔",
    "Light Ceiling": "吸顶灯",
    "Light Ceiling-NNlnaiDJIh": "吸顶灯(变体)",
    "Light Cube": "立方灯",
    "Light Cube-gJpALEpLcy": "立方灯(变体)",
    "Light Desk": "台灯",
    "Light Floor": "落地灯",
    "Light Icosahedron": "二十面体灯",
    "Light Square": "方形灯",
    "Light Switch": "电灯开关",
    "Living Room": "客厅",
    "Lootbox": "战利品箱",
    "Lunars Fancy House": "月神梦幻屋",
    "MS Gundam RX-78-2 with weapons": "高达RX-78-2(带武器)",
    "Magazine": "杂志",
    "Mailbox": "邮箱",
    "Manhole cover": "井盖",
    "Market Stalls": "市场摊位",
    "Market Stand": "市场摊位",
    "Medium Book Shelf": "中书架",
    "Message board": "留言板",
    "Metal Block": "金属块",
    "Metal Door": "金属门",
    "Microwave": "微波炉",
    "Mirror": "镜子",
    "Modular Skate Park kit": "模块化滑板公园套件",
    "Monitor": "显示器",
    "Mouse": "鼠标",
    "Mousepad": "鼠标垫",
    "Mug": "马克杯",
    "Mug With Office Tool": "办公杯",
    "Mushroom": "蘑菇",
    "My room": "我的房间",
    "Night Stand": "床头柜",
    "Nightclub Basement": "夜总会地下室",
    "Notebook": "笔记本",
    "Office Chair": "办公椅",
    "Office Phone": "办公电话",
    "Orange tree": "橙树",
    "Oven": "烤箱",
    "Pagoda": "宝塔",
    "Pagoda-1zS7ucaAd4J": "宝塔(变体)",
    "Painting": "画作",
    "Palm tree": "棕榈树",
    "Palm tree-dXXDwe1BpyO": "棕榈树(变体)",
    "Paper": "纸",
    "Park": "公园",
    "Parking Meter": "停车计时器",
    "Pastel Plume Flowers": "粉彩羽毛花",
    "Patio heater": "庭院取暖器",
    "Pen": "笔",
    "Pencil": "铅笔",
    "Pens": "笔",
    "Phone": "电话",
    "Phone-1L9oJAw6nY2": "电话(变体)",
    "Piano": "钢琴",
    "Pickaxe Gold": "金镐",
    "Pickaxe Wood": "木镐",
    "Pickup Health": "血包",
    "Pickup Heart": "心形拾取物",
    "Pickup Tank": "坦克拾取物",
    "Picture frame": "相框",
    "Pig": "猪",
    "Piggy Bank": "存钱罐",
    "Pillow": "枕头",
    "Pipe": "管道",
    "Plant": "植物",
    "Plant - White Pot": "植物(白盆)",
    "Plant-n31PjUy6Ra": "植物(变体)",
    "Platform": "平台",
    "Play Structure": "游乐设施",
    "Polaroids": "拍立得照片",
    "Potted Plant": "盆栽",
    "Present": "礼物",
    "Prickly pear cactus": "刺梨仙人掌",
    "Printer": "打印机",
    "Propane Tank": "丙烷罐",
    "Pumpkin": "南瓜",
    "Purple Petals": "紫色花瓣",
    "Purse": "钱包",
    "Quick City Skyline": "快速城市天际线",
    "RV": "房车",
    "Raccoon": "浣熊",
    "Rail": "轨道",
    "Rail Corner": "铁轨转角",
    "Rail Incline": "铁轨斜坡",
    "Rail Straight": "直铁轨",
    "RainyDay - Blocks": "雨天积木",
    "Ranking plant": "攀缘植物",
    "Red Smartphone": "红色智能手机",
    "Refrigerator": "冰箱",
    "Refrigirator": "冰箱",
    "Remote control": "遥控器",
    "Road": "道路",
    "Road with sidewalk": "带人行道的路",
    "Robot Enemy Flying": "飞行敌人",
    "Robot Enemy Flying Gun": "飞行敌人(持枪)",
    "Robot Enemy Large": "大型敌人",
    "Robot Enemy Large Gun": "大型敌人(持枪)",
    "Robot Enemy Legs": "腿型敌人",
    "Robot Enemy Legs Gun": "腿型敌人(持枪)",
    "Rock": "岩石",
    "Rock-Xx1Jkg77vJ": "岩石(变体)",
    "Rocking Chair": "摇椅",
    "Rubber Duck": "橡皮鸭",
    "Rubik's cube": "魔方",
    "Rug": "地毯",
    "Rug Round": "圆地毯",
    "SCHOOL BUS": "校车",
    "SF Street": "旧金山街道",
    "Safe": "保险箱",
    "Saxophone": "萨克斯",
    "Scaffolding": "脚手架",
    "Schoolhouse": "校舍",
    "Scissors": "剪刀",
    "Screwdriver": "螺丝刀",
    "Sheep": "羊",
    "Shelf": "架子",
    "Shelf Small": "小架子",
    "Shelf-Wtd7rX7DGl": "架子(变体)",
    "Shop": "商店",
    "Shovel Gold": "金锹",
    "Shower": "淋浴",
    "Sign": "标志",
    "Simple Park Bench": "简易公园长椅",
    "Simple foundation H": "简易地基H",
    "Simple tree": "简易树",
    "Skateboard": "滑板",
    "Skeleton": "骷髅",
    "Skyscraper": "摩天大楼",
    "Skyscraper-XST1j6kYsL": "摩天大楼(变体)",
    "Sloped Duct Pipe": "斜管道",
    "Small Building": "小型建筑",
    "Small Stack of Paper": "一小叠纸",
    "Snow Block": "雪块",
    "Soap": "肥皂",
    "Soccer Field": "足球场",
    "Soda": "汽水",
    "Soda Can": "易拉罐",
    "Sofa": "沙发",
    "Speaker": "音箱",
    "Square window": "方形窗",
    "Stair case": "楼梯间",
    "Staircase": "楼梯",
    "Standing Desk": "站立式办公桌",
    "Stapler": "订书机",
    "Statue": "雕像",
    "Steve": "史蒂夫",
    "Sticky notes": "便利贴",
    "Stone Block": "石块",
    "Stone Pickaxe": "石镐",
    "Stone Shovel": "石锹",
    "Stool": "凳子",
    "Stove": "炉灶",
    "Streetlight": "路灯",
    "Streetlight-Wp6Eh4r9VX": "路灯(变体)",
    "Stumpy tree": "矮胖树",
    "Succulent": "多肉植物",
    "Sunflower": "向日葵",
    "Supermarket Freezer": "超市冷柜",
    "Support": "支架",
    "Support Short": "短支架",
    "Swimming pool": "游泳池",
    "Sword Diamond": "钻石剑",
    "Sword Stone": "石剑",
    "TV": "电视",
    "TV Tower": "电视塔",
    "TV-mBGTVozH1u": "电视(变体)",
    "Table": "桌子",
    "Table Large Circular": "大圆桌",
    "Table Tennis Paddle": "乒乓球拍",
    "Table tennis table": "乒乓球桌",
    "Tank": "坦克",
    "Tape": "胶带",
    "Telescope": "望远镜",
    "Television": "电视机",
    "Tennis court": "网球场",
    "Tent": "帐篷",
    "Tent-0LnXUwcQzk": "帐篷(变体1)",
    "Tent-5Q7qIrfDxA": "帐篷(变体2)",
    "The Entryway - Museum Diorama": "入口通道-博物馆微缩模型",
    "Theatre V0.1": "剧院V0.1",
    "Tissue Box": "纸巾盒",
    "Toaster": "烤面包机",
    "Toaster-6Aoke0DThxh": "烤面包机(变体)",
    "Toilet": "马桶",
    "Toilet Paper stack": "卫生纸堆",
    "Toolbox": "工具箱",
    "Toothbrush": "牙刷",
    "Toothpaste Character": "牙膏角色",
    "Torii Gate": "鸟居",
    "Towel": "毛巾",
    "Towel Rack": "毛巾架",
    "Tower": "塔",
    "Traffic light": "红绿灯",
    "Trapjaw Lily": "捕虫百合",
    "Trash Bin": "垃圾桶",
    "Trash Can": "垃圾桶",
    "Trashcan": "垃圾桶",
    "Trashcan Small": "小垃圾桶",
    "Treadmill": "跑步机",
    "Tree": "树",
    "Tree-1BkD9JnKrE": "树(变体5)",
    "Tree-8qABc2Nslz": "树(变体6)",
    "Tree-QeYQEpgPcC": "树(变体9)",
    "Tree-Ufuhx2aA2Y": "树(变体10)",
    "Tree-VfZbAkek1r": "树(变体4)",
    "Tree-ahBEW2RRgq": "树(变体1)",
    "Tree-b0boebSV1r": "树(变体7)",
    "Tree-bk19zLgwVAW": "树(变体3)",
    "Tree-i4QMw4L64D": "树(变体8)",
    "Tree-s8XdT4FOZz": "树(变体2)",
    "Trophy": "奖杯",
    "Turret Cannon": "炮塔",
    "Turret Gun": "机枪塔",
    "Turret Gun-hThPXDCbwl": "机枪塔(变体)",
    "Turret Teleporter": "传送炮塔",
    "Umbrella": "伞",
    "Urban Park v1": "城市公园v1",
    "Vacuum": "吸尘器",
    "Vacuum Cleaner": "吸尘器",
    "Van": "厢式货车",
    "Various Stacks of Paper": "多叠纸堆",
    "Vase": "花瓶",
    "Vending Machine": "自动售货机",
    "Village Market": "乡村市场",
    "Vine Covered Tree": "藤蔓覆盖的树",
    "Vines": "藤蔓",
    "Wagon": "马车",
    "Wagon-9J0ma6qneqK": "马车(变体)",
    "Wall": "墙",
    "Wall Art 02": "墙面艺术02",
    "Wall Art 03": "墙面艺术03",
    "Wall Art 05": "墙面艺术05",
    "Wall Art 06": "墙面艺术06",
    "Wall Art 06-1U5roiXQZAM": "墙面艺术06(变体)",
    "Wall Corkboard": "软木板",
    "Wall Doorway Square": "方门洞墙",
    "Wall Doorway Wide": "宽门洞墙",
    "Wall Shelf": "壁架",
    "Wall Window": "墙窗",
    "Wall Window Wide": "宽墙窗",
    "Wall Window Wide-Z9HQXeRxiZ": "宽墙窗(变体)",
    "Wardrobe": "衣柜",
    "Warehouse": "仓库",
    "Washer & Dryer": "洗衣烘干机",
    "Washing Machine": "洗衣机",
    "Water Cooler": "饮水机",
    "Water Fountain": "饮水喷泉",
    "Watercolor Set": "水彩套装",
    "Watering Can": "洒水壶",
    "Webcam": "摄像头",
    "Wheat": "小麦",
    "Wheelbarrow": "手推车",
    "Whiteboard": "白板",
    "Wide City from _Life Support_": "生命维持之城",
    "Window": "窗户",
    "Window Blinds": "百叶窗",
    "Window Large": "大窗",
    "Window Round": "圆窗",
    "Window Small": "小窗",
    "Window fan": "窗式风扇",
    "Window-98ZJrd80Q1V": "窗户(变体)",
    "Wine Glass": "酒杯",
    "Wolf": "狼",
    "Wood Axe": "木斧",
    "Wood Chest": "木箱",
    "Wood Planks Block": "木板块",
    "Wood Shovel": "木锹",
    "Wood bridge": "木桥",
    "Wooden Sword": "木剑",
    "Wool Carpet": "羊毛地毯",
    "Workbench": "工作台",
    "Wrench": "扳手",
    "Wrench-1qHVKaDWub": "扳手(变体1)",
    "Wrench-yB1WmvFQNr": "扳手(变体2)",
    "Xylophone": "木琴",
    "Yeti": "雪人",
    "Yucca Plant": "丝兰植物",
    "Zombie": "僵尸",
    "arrow": "箭头",
    "arrow-basic": "基础箭头",
    "arrow-basic-rounded": "基础圆角箭头",
    "arrow-rounded": "圆角箭头",
    "box-large": "大箱子",
    "box-long": "长箱子",
    "box-small": "小箱子",
    "box-wide": "宽箱子",
    "building-a": "建筑A",
    "building-b": "建筑B",
    "building-c": "建筑C",
    "building-d": "建筑D",
    "building-e": "建筑E",
    "building-f": "建筑F",
    "building-g": "建筑G",
    "building-h": "建筑H",
    "building-i": "建筑I",
    "building-j": "建筑J",
    "building-k": "建筑K",
    "building-l": "建筑L",
    "building-m": "建筑M",
    "building-n": "建筑N",
    "building-o": "建筑O",
    "building-p": "建筑P",
    "building-q": "建筑Q",
    "building-r": "建筑R",
    "building-s": "建筑S",
    "building-t": "建筑T",
    "buliding": "建筑",
    "button-floor-round": "圆形地面按钮",
    "button-floor-round-small": "小圆形地面按钮",
    "button-floor-square": "方形地面按钮",
    "button-floor-square-small": "小方形地面按钮",
    "catwalk-corner": "走廊转角",
    "catwalk-cross": "走廊十字",
    "catwalk-junction": "走廊T字口",
    "catwalk-stairs": "走廊楼梯",
    "catwalk-stairs-loop": "走廊环形楼梯",
    "catwalk-straight": "直走廊",
    "chimney-basic": "基础烟囱",
    "chimney-large": "大烟囱",
    "chimney-medium": "中烟囱",
    "chimney-small": "小烟囱",
    "clipboard": "写字板",
    "cog-a": "齿轮A",
    "cog-b": "齿轮B",
    "cog-c": "齿轮C",
    "cog-d": "齿轮D",
    "cog-e": "齿轮E",
    "cone": "锥桶",
    "conveyor": "传送带",
    "conveyor-bars": "传送带(栏杆)",
    "conveyor-bars-fence": "传送带(栏杆围栏)",
    "conveyor-bars-fence-slope": "传送带(栏杆围栏斜坡)",
    "conveyor-bars-high": "传送带(高栏杆)",
    "conveyor-bars-high-slope": "传送带(高栏杆斜坡)",
    "conveyor-bars-sides": "传送带(侧栏杆)",
    "conveyor-bars-stripe": "传送带(条纹栏杆)",
    "conveyor-bars-stripe-fence": "传送带(条纹栏杆围栏)",
    "conveyor-bars-stripe-fence-slope": "传送带(条纹栏杆围栏斜坡)",
    "conveyor-bars-stripe-high": "传送带(条纹高栏杆)",
    "conveyor-bars-stripe-high-slope": "传送带(条纹高栏杆斜坡)",
    "conveyor-bars-stripe-side": "传送带(条纹侧栏杆)",
    "conveyor-corner": "传送带转角",
    "conveyor-cross": "传送带十字",
    "conveyor-junction-t": "传送带T字口",
    "conveyor-long": "长传送带",
    "conveyor-long-part-end": "长传送带(端部)",
    "conveyor-long-part-middle": "长传送带(中部)",
    "conveyor-long-sides": "长传送带(侧边)",
    "conveyor-long-sides-part-end": "长传送带(侧边端部)",
    "conveyor-long-sides-part-middle": "长传送带(侧边中部)",
    "conveyor-long-stripe": "长传送带(条纹)",
    "conveyor-long-stripe-sides": "长传送带(条纹侧边)",
    "conveyor-long-stripe-sides-part-end": "长传送带(条纹侧边端部)",
    "conveyor-long-stripe-sides-part-middle": "长传送带(条纹侧边中部)",
    "conveyor-sides": "传送带(侧边)",
    "conveyor-sides-cross": "传送带(侧边十字)",
    "conveyor-sides-junction-t": "传送带(侧边T字口)",
    "conveyor-stripe": "传送带(条纹)",
    "conveyor-stripe-corner": "传送带(条纹转角)",
    "conveyor-stripe-cross": "传送带(条纹十字)",
    "conveyor-stripe-junction-t": "传送带(条纹T字口)",
    "conveyor-stripe-part-end": "传送带(条纹端部)",
    "conveyor-stripe-part-middle": "传送带(条纹中部)",
    "conveyor-stripe-sides": "传送带(条纹侧边)",
    "conveyor-stripe-sides-cross": "传送带(条纹侧边十字)",
    "conveyor-stripe-sides-junction-t": "传送带(条纹侧边T字口)",
    "crane": "起重机",
    "crane-lift": "起重机升降机",
    "crane-magnet": "起重机磁铁",
    "detail-tank": "细节储罐",
    "dome": "穹顶",
    "door": "门",
    "door-wide-closed": "宽门(关闭)",
    "door-wide-half": "宽门(半开)",
    "door-wide-open": "宽门(打开)",
    "floor": "地面",
    "floor-large": "大地面",
    "flower": "花",
    "hex fence": "六角围栏",
    "hopper-high-round": "高圆形料斗",
    "hopper-high-square": "高方形料斗",
    "hopper-round": "圆形料斗",
    "hopper-square": "方形料斗",
    "indicator-special-area": "特殊区域指示器",
    "indicator-special-arrow": "特殊箭头指示器",
    "indicator-special-cross": "特殊十字指示器",
    "indicator-special-lines": "特殊线条指示器",
    "lever-double": "双杆控制杆",
    "lever-single": "单杆控制杆",
    "low poly city for city": "低多边形城市",
    "machine": "机器",
    "machine-bed": "机器底座",
    "machine-connection-hole": "机器连接孔",
    "machine-connection-pipe": "机器连接管",
    "machine-fortified": "加固机器",
    "machine-window": "机器窗口",
    "machine-window-bar": "机器窗口栏",
    "minecart": "矿车",
    "oopi": "Oopi",
    "pipe-glass-large": "大玻璃管道",
    "pipe-glass-large-bend": "大玻璃管道(弯头)",
    "pipe-glass-large-bump": "大玻璃管道(凸起)",
    "pipe-glass-large-cross": "大玻璃管道(十字)",
    "pipe-glass-large-curve": "大玻璃管道(曲线)",
    "pipe-glass-large-junction": "大玻璃管道(T字口)",
    "pipe-glass-large-long": "大玻璃管道(长)",
    "pipe-glass-large-side": "大玻璃管道(侧面)",
    "pipe-glass-large-valve": "大玻璃管道(阀门)",
    "pipe-large": "大管道",
    "pipe-large-bend": "大管道(弯头)",
    "pipe-large-bump": "大管道(凸起)",
    "pipe-large-cross": "大管道(十字)",
    "pipe-large-curve": "大管道(曲线)",
    "pipe-large-junction": "大管道(T字口)",
    "pipe-large-long": "大管道(长)",
    "pipe-large-side": "大管道(侧面)",
    "pipe-large-valve": "大管道(阀门)",
    "piston-round": "圆形活塞",
    "piston-square": "方形活塞",
    "piston-thin-round": "细圆形活塞",
    "piston-thin-square": "细方形活塞",
    "plan": "平面图",
    "retail stores": "零售商店",
    "robot-arm-a": "机械臂A",
    "robot-arm-b": "机械臂B",
    "salford street": "索尔福德街",
    "scanner-high": "高扫描器",
    "scanner-low": "低扫描器",
    "screen-flat": "平面屏幕",
    "screen-hanging-small": "小悬挂屏幕",
    "screen-hanging-wide": "宽悬挂屏幕",
    "screen-panel-flat": "平面屏幕面板",
    "screen-panel-small": "小屏幕面板",
    "screen-panel-wide": "宽屏幕面板",
    "screen-small": "小屏幕",
    "screen-wide": "宽屏幕",
    "set design": "场景设计",
    "shoji door": "障子门",
    "street": "街道",
    "structure-corner-inner": "结构内角",
    "structure-corner-outer": "结构外角",
    "structure-doorway": "结构门洞",
    "structure-doorway-wide": "结构宽门洞",
    "structure-high": "高结构",
    "structure-medium": "中结构",
    "structure-short": "短结构",
    "structure-tall": "高耸结构",
    "structure-wall": "结构墙",
    "structure-window": "结构窗",
    "structure-window-wide": "结构宽窗",
    "structure-yellow-high": "黄色高结构",
    "structure-yellow-medium": "黄色中结构",
    "structure-yellow-short": "黄色短结构",
    "structure-yellow-tall": "黄色高耸结构",
    "top": "顶部",
    "top-large": "大顶部",
    "top-large-checkerboard": "大棋盘格顶部",
    "troncityscape1 #FV7": "电子城景#FV7",
    "uncolored City": "未上色城市",
    "warning-orange": "橙色警示",
    "warning-traffic": "交通警示",
    "東京タワー": "东京塔"
  };
  function translateModelName(enName) {
    if (!enName) return null;
    var stem = enName.replace(/\.glb$/, "");
    return MODEL_NAME_CN[stem] || null;
  }


  // Custom procedural blocks (project's own Minecraft-style blocks)
  var CUSTOM_BLOCKS = [
    { file: 'block_full', name: '完整方块', geomKey: 'full', icon: '🟫' },
    { file: 'block_slab', name: '半砖', geomKey: 'slab', icon: '🟫' },
    { file: 'block_pillar', name: '柱子', geomKey: 'pillar', icon: '🟫' },
    { file: 'block_panel', name: '面板', geomKey: 'panel', icon: '🟫' },
    { file: 'block_fence', name: '栅栏', geomKey: 'fence', icon: '🟫' },
    { file: 'block_grate', name: '格栅', geomKey: 'grate', icon: '🟫' },
    { file: 'block_thin', name: '薄面板', geomKey: 'thinPanel', icon: '🟫' },
    { file: 'block_beam', name: '横梁', geomKey: 'beam', icon: '🟫' },
    { file: 'block_ring', name: '圆环', geomKey: 'ring', icon: '🟫' },
    { file: 'block_cylthin', name: '细圆柱', geomKey: 'cylThin', icon: '🟫' },
    { file: 'block_cylwide', name: '粗圆柱', geomKey: 'cylWide', icon: '🟫' },
    { file: 'block_slabhalf', name: '半半砖', geomKey: 'slabHalf', icon: '🟫' },
    { file: 'block_wideslab', name: '宽半砖', geomKey: 'wideSlab', icon: '🟫' },
  ];

  // Parameters mirroring scene defaults
  var params = {
    vignetteCenter: 40, vignetteStrength: 1, vignetteColor: '#040911',
    ambientIntensity: 1.0,
    dirLightIntensity: 25,
    fillIntensity: 0,
    rimIntensity: 0,
    moonLightIntensity: 180,
    bottomLightIntensity: 0,
    snowSize: 0.16, snowSpeed: 0.012, snowOpacity: 0.7,
    toneMappingExposure: 0.3,
    sceneBgColor: '#12182c',
    hemiIntensity: 0,
    lightProfile: 'tree',
    shadowSoftness: 4096,
    shadowBias: 0.001,
    cameraFar: 1000,
    fogNear: 6,
    fogFar: 17,
    devLightIntensity: 8,
    devLightDistance: 32,
    devLightAngle: 0.5,
    devLightPenumbra: 0.55,
    windAngleOffset: 0.75,
    windPitchAngle: -0.02,
    windDistance: 8.7,
    windHeightBias: 0,
    flowerAngleOffset: -3.14,
    flowerPitchAngle: 0,
    flowerDistance: 8.6,
    flowerHeightBias: 0,
    snowAngleOffset: -1.77,
    snowPitchAngle: -0.4,
    snowDistance: 7.9,
    snowHeightBias: 2.2,
    moonAngleOffset: 0.22,
    moonPitchAngle: 0.35,
    moonDistance: 9.3,
    moonHeightBias: -1.8,
  };

  var cameraPresetKeys = {
    wind: { angleOffset: 'windAngleOffset', pitchAngle: 'windPitchAngle', distance: 'windDistance', heightBias: 'windHeightBias' },
    flower: { angleOffset: 'flowerAngleOffset', pitchAngle: 'flowerPitchAngle', distance: 'flowerDistance', heightBias: 'flowerHeightBias' },
    snow: { angleOffset: 'snowAngleOffset', pitchAngle: 'snowPitchAngle', distance: 'snowDistance', heightBias: 'snowHeightBias' },
    moon: { angleOffset: 'moonAngleOffset', pitchAngle: 'moonPitchAngle', distance: 'moonDistance', heightBias: 'moonHeightBias' },
  };

  // ============ Orbit Controls ============
  var orbit = null; // Initialized in setup() once T is available

  function captureOrbitFromCamera() {
    if (!camera) return;
    var dx = camera.position.x - orbit.target.x;
    var dy = camera.position.y - orbit.target.y;
    var dz = camera.position.z - orbit.target.z;
    orbit.spherical.radius = Math.sqrt(dx*dx + dy*dy + dz*dz);
    orbit.spherical.theta = Math.atan2(dz, dx);
    orbit.spherical.phi = Math.acos(Math.max(-1, Math.min(1, dy / Math.max(0.01, orbit.spherical.radius))));
    if (isNaN(orbit.spherical.phi)) orbit.spherical.phi = Math.PI/2.5;
    orbit.spherical.radius = Math.max(orbit.minR, Math.min(orbit.maxR, orbit.spherical.radius));
  }

  function applyOrbitToCamera(dt) {
    if (!camera || !T) return;
    dt = Math.min(dt || 0.016, 0.1);
    orbit.spherical.phi = Math.max(0.05, Math.min(Math.PI - 0.05, orbit.spherical.phi));
    orbit.spherical.radius = Math.max(orbit.minR, Math.min(orbit.maxR, orbit.spherical.radius));
    var sp = orbit.spherical;
    var sinPhi = Math.sin(sp.phi);
    camera.position.set(
      orbit.target.x + sp.radius * sinPhi * Math.cos(sp.theta),
      orbit.target.y + sp.radius * Math.cos(sp.phi),
      orbit.target.z + sp.radius * sinPhi * Math.sin(sp.theta)
    );
    camera.lookAt(orbit.target);
  }

  // ============ Dev Mode Toggle ============
  function toggleDevMode() {
    if (!setupDone) { pendingToggle = true; console.log('[DevMode] 等待场景加载完成后进入'); return; }
    if (toggleDevMode._guard) return;
    toggleDevMode._guard = true;
    setTimeout(function(){ toggleDevMode._guard = false; }, 150);
    devMode = !devMode;
    window.__moonDevModeActive = devMode; window.__moonDevFreeViewActive = devMode && freeView;
    if (devPanel) devPanel.style.display = devMode ? 'flex' : 'none';

    if (devMode) {
      document.body.style.cursor = 'default';
      var cg = document.getElementById('cursor-glow'); if (cg) cg.style.display = 'none';
      if (scrollCtrl) scrollCtrl._devModePaused = true;
      captureOrbitFromCamera();
      bindInputs();
      console.log('[DevMode] ENTERED - camera=', !!camera, 'T=', !!T, 'orbit=', !!orbit);
      showToast('开发者模式已开启，按 9 退出', 'info');
    } else {
      document.body.style.cursor = '';
      var cg2 = document.getElementById('cursor-glow'); if (cg2) cg2.style.display = '';
      if (scrollCtrl) {
        scrollCtrl._devModePaused = false;
        if (scrollCtrl._overrideCameraState && camera) {
          scrollCtrl._overrideCameraState(camera.position, orbit.target);
        }
      }
      unbindInputs();
      if (devTickId) { cancelAnimationFrame(devTickId); devTickId = null; }
      deselectModel();
      orbit.mouse.left = false; orbit.mouse.middle = false; orbit.mouse.right = false;
      showToast('开发者模式已退出', 'info');
    }
  }

  // ============ Unified Mouse Handling ============
  var dragState = { active: false, isObjectDrag: false, isFreeLook: false, isCylinderRotate: false, lastX: 0, lastY: 0, offset: null };
  var dragPlane = null; // Initialized in setup()
  var _reusableRaycaster = null;
  var _reusableMouse = null;
  var devTickId = null;
  var freeView = false;
  var keyState = {};

  // Raycast against instanced mesh blocks (main scene cylinder)
  function raycastBlockInstance(mx, my) {
    if (!camera || !T) return null;
    var groups = window.__moonCylinderGroups;
    if (!groups) return null;
    _reusableMouse.x = (mx / window.innerWidth) * 2 - 1;
    _reusableMouse.y = -(my / window.innerHeight) * 2 + 1;
    _reusableRaycaster.setFromCamera(_reusableMouse, camera);
    var meshes = [];
    Object.keys(groups).forEach(function(key) {
      var m = groups[key];
      if (m && m.isInstancedMesh) meshes.push(m);
    });
    if (meshes.length === 0) return null;
    var intersects = _reusableRaycaster.intersectObjects(meshes);
    if (intersects.length === 0) return null;
    var intersect = intersects[0];
    var hitMesh = intersect.object;
    var themeKey = hitMesh.userData.themeKey;
    if (!themeKey || themeKey === 'empty' || themeKey === 'accent') return null;
    var openedThemes = window.__moonOpenedThemes || {};
    if (openedThemes[themeKey]) return { themeKey: themeKey, alreadyOpened: true };
    var matrix = new T.Matrix4();
    hitMesh.getMatrixAt(intersect.instanceId, matrix);
    var worldPos = new T.Vector3();
    worldPos.setFromMatrixPosition(matrix);
    return { themeKey: themeKey, alreadyOpened: false, worldPos: worldPos, mesh: hitMesh, instanceId: intersect.instanceId, entry: makeBlockInstanceEntry(hitMesh, intersect.instanceId, themeKey, worldPos) };
  }

  function makeBlockInstanceEntry(mesh, instanceId, themeKey, worldPos) {
    if (!mesh || instanceId === undefined || instanceId === null) return null;
    mesh.userData._devBlockEntries = mesh.userData._devBlockEntries || {};
    var id = 'BLOCK-' + themeKey + '-' + instanceId;
    if (mesh.userData._devBlockEntries[id]) {
      mesh.userData._devBlockEntries[id].transform.pos.copy(worldPos);
      return mesh.userData._devBlockEntries[id];
    }
    var entry = {
      id: id,
      type: 'model',
      native: true,
      isBlockInstance: true,
      mesh: mesh,
      instanceId: instanceId,
      file: '方块实例 ' + themeKey + ' #' + instanceId,
      transform: { pos: worldPos.clone(), rot: new T.Euler(), scale: 1 }
    };
    mesh.userData._devBlockEntries[id] = entry;
    placedModels.push(entry);
    return entry;
  }

  function applyBlockInstanceTransform(entry) {
    if (!entry || !entry.isBlockInstance || !entry.mesh || entry.instanceId === undefined) return;
    var mat = new T.Matrix4();
    var quat = new T.Quaternion().setFromEuler(entry.transform.rot || new T.Euler());
    var sc = entry.transform.scale || 1;
    mat.compose(entry.transform.pos, quat, new T.Vector3(sc, sc, sc));
    entry.mesh.setMatrixAt(entry.instanceId, mat);
    entry.mesh.instanceMatrix.needsUpdate = true;
  }

  function triggerBlockFlipFromDev(worldPos, themeKey) {
    var triggerFn = window.__moonTriggerBlockFlip;
    if (triggerFn) {
      triggerFn(worldPos, themeKey);
      showToast('已触发 ' + (themeKey === 'wind' ? '风' : themeKey === 'flower' ? '花' : themeKey === 'snow' ? '雪' : '月') + ' 板块翻转', 'success');
    }
  }

  function restoreAllFlips(themeKey) {
    var resetFn = window.__moonResetAllFlips;
    if (resetFn) {
      resetFn(themeKey || null);
      showToast(themeKey ? '已恢复板块' : '已恢复全部板块', 'info');
    }
  }

  function getCurrentThemeKey() {
    if (!camera || !T) return 'wind';
    var lookTarget = orbit ? orbit.target : new T.Vector3(0, 0, 0);
    var y = lookTarget.y;
    var SECTION_Y = window.__moonSectionY || { wind: [-6,-3], flower: [0,3], snow: [6,9], moon: [11.5,15] };
    if (y >= SECTION_Y.moon[0]) return 'moon';
    if (y >= SECTION_Y.snow[0]) return 'snow';
    if (y >= SECTION_Y.flower[0]) return 'flower';
    return 'wind';
  }

  function selectedObject3D() { return selectedModel ? selectedModel.mesh : null; }
  function selectedTransformView(entry) {
    if (!entry) return { position: new T.Vector3(), rotation: new T.Euler(), scale: new T.Vector3(1,1,1) };
    if (entry.isBlockInstance) return { position: entry.transform.pos, rotation: entry.transform.rot, scale: new T.Vector3(entry.transform.scale, entry.transform.scale, entry.transform.scale) };
    return entry.mesh || entry.light || { position: new T.Vector3(), rotation: new T.Euler(), scale: new T.Vector3(1,1,1) };
  }
  function ensureDevTick() { if (!devTickId) devTickId = requestAnimationFrame(devTick); }
  function setFreeView(enabled) {
    freeView = !!enabled;
    window.__moonDevFreeViewActive = devMode && freeView;
    keyState[' '] = false; keyState.space = false;
    if (freeView && document.pointerLockElement && document.exitPointerLock) document.exitPointerLock();
    dragState.active = false; dragState.isObjectDrag = false; dragState.isFreeLook = false; dragState.isCylinderRotate = false; orbit.mouse.left = false;
    document.body.style.cursor = freeView ? 'crosshair' : 'default';
    if (!freeView) {
      // Exiting free view: capture current camera as orbit state so it stays in place
      captureOrbitFromCamera();
      // If maze is active, notify it that we're taking over the camera
      var wm = window.__moonWindMaze;
      if (wm && wm.active && wm.cameraMode === 'firstPerson') {
        // Switch maze to completed/frozen state so it doesn't fight for camera
        wm.cameraMode = 'completed';
        wm.controlsReady = false;
      }
    } else {
      captureOrbitFromCamera();
    }
    showToast(freeView ? '自由视角已开启：左键看向，右键旋转圆柱，WASD/QE移动，按 8 退出' : '自由视角已退出：视角定在原地 | Ctrl+Z撤回', 'info');
  }

  function onMouseDown(e) {
    if (window.__moonSnowGameActive||window.__moonFlowerGameActive||window.__moonFlowerShopActive||window.__moonCardGameActive) return;
  if (!devMode || e.target.closest('#dev-panel')) return;
    if (e.button !== 0 && e.button !== 2) return;
    e.preventDefault();
    e.stopPropagation();
    window.__moonDevHandledPointer = Date.now();
    dragState.active = true; dragState.lastX = e.clientX; dragState.lastY = e.clientY;
    if (freeView && e.button === 2) { dragState.isCylinderRotate = true; return; }
    if (freeView) { dragState.isFreeLook = true; return; }
    if (e.button !== 0) return;

    // 首先检查已放置的模型/灯光（优先级高于原生方块实例）
    var clickHit = raycastSelectable(e.clientX, e.clientY);
    if (clickHit && clickHit._deform && !clickHit._deform.animating &&
        clickHit._deform.front && clickHit._deform.back) {
      toggleDeformEntry(clickHit);
      if (selectedModel !== clickHit) selectByEntry(clickHit);
      return;
    }
    if (clickHit) {
      selectByEntry(clickHit);
    } else {
      // 没有放置模型被命中时，检查原生方块实例
      var blockHit = raycastBlockInstance(e.clientX, e.clientY);
      if (blockHit && blockHit.entry) {
        selectByEntry(blockHit.entry);
        return;
      }
    }

    if (selectedModel) {
      dragState.isObjectDrag = true;
      // Capture undo snapshot at drag start
      dragState._undoSnap = snapshotEntry(selectedModel);
      dragState._undoTime = Date.now();
      var obj = selectedObject3D();
      var editPos = selectedModel.isBlockInstance ? selectedModel.transform.pos : obj.position;
      var isect = raycastGroundAt(e.clientX, e.clientY, editPos.y);
      dragState.offset = isect ? isect.sub(editPos) : new T.Vector3();
    }
  }

  function onMouseMove(e) {
    if (window.__moonSnowGameActive||window.__moonFlowerGameActive||window.__moonFlowerShopActive||window.__moonCardGameActive) return;
    if (!devMode || !dragState.active) return;
    var dx = e.clientX - dragState.lastX, dy = e.clientY - dragState.lastY;
    if (freeView && dragState.isCylinderRotate) {
      var cyl = window.__moonMainSceneGroup || window.__moonCylinderRoot;
      if (cyl) { cyl.rotation.y += dx * 0.01; cyl.rotation.x += dy * 0.004; }
    } else if (freeView && dragState.isFreeLook) {
      orbit.spherical.theta -= dx * orbit.rotateSpeed; orbit.spherical.phi -= dy * orbit.rotateSpeed; applyOrbitToCamera(0.016);
    } else if (dragState.isObjectDrag && selectedModel) {
      var obj = selectedObject3D();
      if (selectedModel.isBlockInstance) {
        if (keyState.shift) selectedModel.transform.pos.y -= dy * 0.035;
        else { var bp = raycastGroundAt(e.clientX, e.clientY, selectedModel.transform.pos.y); if (bp) selectedModel.transform.pos.copy(bp.sub(dragState.offset || new T.Vector3())); }
        applyBlockInstanceTransform(selectedModel);
      } else if (keyState.shift) obj.position.y -= dy * 0.035;
      else { var p = raycastGroundAt(e.clientX, e.clientY, obj.position.y); if (p) obj.position.copy(p.sub(dragState.offset || new T.Vector3())); }
      updateLightTarget(selectedModel); updateSelectionBox(); updateTransformPanelValues();
    }
    dragState.lastX = e.clientX; dragState.lastY = e.clientY;
  }

  function onMouseUp(e) {
    if (window.__moonSnowGameActive||window.__moonFlowerGameActive||window.__moonFlowerShopActive||window.__moonCardGameActive) return;
  if (!devMode) return;
    if (e.button === 0 || e.button === 2 || e.type === 'mouseleave') {
      // Push undo for drag if the object actually moved
      if (dragState.isObjectDrag && dragState._undoSnap && selectedModel) {
        var curSnap = snapshotEntry(selectedModel);
        if (curSnap && (Math.abs(curSnap.pos.x - dragState._undoSnap.pos.x) > 0.001 || Math.abs(curSnap.pos.y - dragState._undoSnap.pos.y) > 0.001 || Math.abs(curSnap.pos.z - dragState._undoSnap.pos.z) > 0.001)) {
          pushUndo({ type: 'transform', id: selectedModel.id, prev: dragState._undoSnap, _time: Date.now() });
        }
      }
      dragState.active = false; dragState.isObjectDrag = false; dragState.isFreeLook = false; dragState.isCylinderRotate = false; updateTransformPanel();
    }
  }

  function onWheel(e) {
    if (window.__moonSnowGameActive||window.__moonFlowerGameActive||window.__moonFlowerShopActive||window.__moonCardGameActive) return;
  if (!devMode || e.target.closest('#dev-panel')) return;
    e.preventDefault();
    if (!freeView && selectedModel) {
      // Capture undo for scroll scaling (merge within 500ms)
      var nowW = Date.now();
      var lastW = undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
      if (!lastW || lastW.type !== 'transform' || lastW.id !== selectedModel.id || (nowW - lastW._time) > 500) {
        pushUndo({ type: 'transform', id: selectedModel.id, prev: snapshotEntry(selectedModel), _time: nowW });
      }
      var obj = selectedObject3D(), factor = e.deltaY > 0 ? 0.92 : 1.08;
      if (selectedModel.type === 'light') { selectedModel.helperScale = Math.max(0.15, Math.min(6, (selectedModel.helperScale || 1) * factor)); obj.scale.setScalar(selectedModel.helperScale); }
      else if (selectedModel.isBlockInstance) { selectedModel.transform.scale = Math.max(0.01, Math.min(80, selectedModel.transform.scale * factor)); applyBlockInstanceTransform(selectedModel); }
      else obj.scale.setScalar(Math.max(0.01, Math.min(80, obj.scale.x * factor)));
      updateSelectionBox(); updateTransformPanelValues(); return;
    }
    var zoomFactor = e.deltaY > 0 ? (1 + orbit.zoomSpeed) : (1 - orbit.zoomSpeed);
    orbit.spherical.radius *= zoomFactor; orbit.spherical.radius = Math.max(orbit.minR, Math.min(orbit.maxR, orbit.spherical.radius)); applyOrbitToCamera(0.016);
  }

  function onKeyDown(e) {
    var tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    var k = e.key.toLowerCase(); keyState[k] = true; if (e.code) keyState[e.code.toLowerCase()] = true;
    if ((window.__moonSnowGameActive||window.__moonFlowerGameActive||window.__moonFlowerShopActive||window.__moonCardGameActive) && e.key !== '9') { e.preventDefault(); return; }
    if ((window.__moonSnowGameActive||window.__moonFlowerGameActive||window.__moonFlowerShopActive||window.__moonCardGameActive) && e.key === '9') { e.preventDefault(); return; }
    if (e.key === '9') { e.preventDefault(); toggleDevMode(); return; }
    if (e.key === '8' && devMode) { e.preventDefault(); setFreeView(!freeView); ensureDevTick(); return; }
    if (!devMode) return;
    // Key 5: flip current theme's blocks
    if (e.key === '5') {
      e.preventDefault();
      var tk = getCurrentThemeKey();
      var openedThemes = window.__moonOpenedThemes || {};
      if (openedThemes[tk]) {
        showToast('「' + tk + '」板块已翻开，按 6 恢复', 'warn');
        triggerDeformGroup('back');
        return;
      }
      // Trigger flip at center of theme
      var SECTION_Y = window.__moonSectionY || {};
      var range = SECTION_Y[tk] || [0, 0];
      var centerY = (range[0] + range[1]) / 2;
      var centerPos = new T.Vector3(0, centerY, 0);
      triggerBlockFlipFromDev(centerPos, tk);
      triggerDeformGroup('back');
      return;
    }
    // Key 6: restore blocks
    if (e.key === '6') {
      e.preventDefault();
      if (keyState.shift) {
        // Shift+6: restore only current theme
        var rtk = getCurrentThemeKey();
        restoreAllFlips(rtk);
      } else {
        restoreAllFlips(null);
      }
      triggerDeformGroup('front');
      return;
    }
    // Deformation shortcuts: F=正面 B=背面 G=翻转 X=清除
    if (selectedModel && selectedModel.type === 'model') {
      var entry = selectedModel;
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setDeformFront(entry);
        updateSelectionBox();
        showToast('已设置正面变形状态 [F]', 'success');
        return;
      }
      if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        setDeformBack(entry);
        updateSelectionBox();
        showToast('已设置背面变形状态 [B]', 'success');
        return;
      }
      if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        if (!entry._deform || !entry._deform.front || !entry._deform.back) {
          showToast('请先设置正面[F]和背面[B]状态', 'warn');
          return;
        }
        var tg = (entry._deform.state === 'front') ? 'back' : 'front';
        triggerDeformEntry(entry, tg);
        updateTransformPanel();
        showToast('变形翻转 [G]: ' + (tg === 'front' ? '正面' : '背面'), 'info');
        return;
      }
      if (e.key === 'x' || e.key === 'X') {
        e.preventDefault();
        clearDeform(entry);
        updateSelectionBox();
        showToast('已清除变形数据 [X]', 'info');
        return;
      }
    }
    // Ctrl+Z: undo
    if (e.key === 'z' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); performUndo(); return; }
    if (k === 'escape') { deselectModel(); return; }
    if ((k === 'delete' || k === 'backspace') && selectedModel) { deleteSelectedModel(); e.preventDefault(); return; }
    if (!freeView && selectedModel) {
      if (k === 'r') { selectedModel._rotateMode = !selectedModel._rotateMode; updateTransformPanel(); showToast(selectedModel._rotateMode ? '旋转模式' : '移动模式', 'info'); }
      // WSAD: fine-tune position (up/down/left/right)
      var nudgeStep = keyState.shift ? 0.03 : 0.1;
      if (k === 'w') { nudgeModel(0, nudgeStep, 0); e.preventDefault(); }
      if (k === 's') { nudgeModel(0, -nudgeStep, 0); e.preventDefault(); }
      if (k === 'a') { nudgeModel(-nudgeStep, 0, 0); e.preventDefault(); }
      if (k === 'd') { nudgeModel(nudgeStep, 0, 0); e.preventDefault(); }
      // QE: rotate Y
      var rotStep = keyState.shift ? 0.03 : 0.1;
      if (k === 'q') { var objQ = selectedObject3D(); if (objQ) { var nowQ=Date.now(); var lastQ=undoStack.length>0?undoStack[undoStack.length-1]:null; if(!lastQ||lastQ.type!=='transform'||lastQ.id!==selectedModel.id||(nowQ-lastQ._time)>500) pushUndo({type:'transform',id:selectedModel.id,prev:snapshotEntry(selectedModel),_time:nowQ}); if(selectedModel.isBlockInstance){selectedModel.transform.rot.y-=rotStep;applyBlockInstanceTransform(selectedModel);}else objQ.rotation.y -= rotStep; updateSelectionBox(); updateTransformPanelValues(); } e.preventDefault(); }
      if (k === 'e') { var objE = selectedObject3D(); if (objE) { var nowE=Date.now(); var lastE=undoStack.length>0?undoStack[undoStack.length-1]:null; if(!lastE||lastE.type!=='transform'||lastE.id!==selectedModel.id||(nowE-lastE._time)>500) pushUndo({type:'transform',id:selectedModel.id,prev:snapshotEntry(selectedModel),_time:nowE}); if(selectedModel.isBlockInstance){selectedModel.transform.rot.y+=rotStep;applyBlockInstanceTransform(selectedModel);}else objE.rotation.y += rotStep; updateSelectionBox(); updateTransformPanelValues(); } e.preventDefault(); }
      // JK: forward/backward (Z axis)
      if (k === 'j') { nudgeModel(0, 0, nudgeStep); e.preventDefault(); }
      if (k === 'k') { nudgeModel(0, 0, -nudgeStep); e.preventDefault(); }
      // Arrow keys (existing)
      if (k === 'arrowup') { nudgeModel(0, keyState.shift ? 0 : 0.1, keyState.shift ? -0.1 : 0); e.preventDefault(); }
      if (k === 'arrowdown') { nudgeModel(0, keyState.shift ? 0 : -0.1, keyState.shift ? 0.1 : 0); e.preventDefault(); }
      if (k === 'arrowleft') { nudgeModel(-0.1, 0, 0); e.preventDefault(); }
      if (k === 'arrowright') { nudgeModel(0.1, 0, 0); e.preventDefault(); }
      var step = keyState.shift ? 0.03 : 0.1;
      if (e.code === 'Numpad8') { nudgeModel(0, 0, -step); e.preventDefault(); }
      if (e.code === 'Numpad2') { nudgeModel(0, 0, step); e.preventDefault(); }
      if (e.code === 'Numpad4') { nudgeModel(-step, 0, 0); e.preventDefault(); }
      if (e.code === 'Numpad6') { nudgeModel(step, 0, 0); e.preventDefault(); }
      if (e.code === 'Numpad7') { nudgeModel(0, step, 0); e.preventDefault(); }
      if (e.code === 'Numpad9') { nudgeModel(0, -step, 0); e.preventDefault(); }
    }
  }
  function onKeyUp(e) { keyState[e.key.toLowerCase()] = false; if (e.code) keyState[e.code.toLowerCase()] = false; }
  function onBlur() { for (var k in keyState) keyState[k] = false; }
  function onContextMenu(e) { if (devMode && !e.target.closest('#dev-panel')) e.preventDefault(); }

  var inputsBound = false;
  function bindInputs() { if (inputsBound) return; inputsBound = true; document.addEventListener('mousedown', onMouseDown); document.addEventListener('mousemove', onMouseMove); document.addEventListener('mouseup', onMouseUp); document.addEventListener('mouseleave', onMouseUp); document.addEventListener('wheel', onWheel, { passive: false }); document.addEventListener('keyup', onKeyUp); document.addEventListener('contextmenu', onContextMenu); window.addEventListener('blur', onBlur); ensureDevTick(); }
  function unbindInputs() { inputsBound = false; if (freeView) setFreeView(false); document.removeEventListener('mousedown', onMouseDown); document.removeEventListener('mousemove', onMouseMove); document.removeEventListener('mouseup', onMouseUp); document.removeEventListener('mouseleave', onMouseUp); document.removeEventListener('wheel', onWheel); document.removeEventListener('keyup', onKeyUp); document.removeEventListener('contextmenu', onContextMenu); window.removeEventListener('blur', onBlur); }

  function devTick() {
    window.__moonDevModeActive = devMode; window.__moonDevFreeViewActive = devMode && freeView;
    if (!devMode) { devTickId = null; return; }
    try { updateDeformAnimations(0.016); } catch(e) { console.error('[DevMode] updateDeformAnimations error:', e); deformAnimations.length = 0; }
    if (idLabel && idLabel.visible && selectedModel) updateIdLabel();
    if (freeView && camera) {
      var dt = 0.016, moveSpeed = (keyState.shift ? 16 : 6) * dt;
      var fwd = new T.Vector3(); camera.getWorldDirection(fwd).normalize();
      var right = new T.Vector3().crossVectors(fwd, new T.Vector3(0, 1, 0)).normalize();
      var up = new T.Vector3(0, 1, 0), move = new T.Vector3();
      if (keyState.w) move.add(fwd); if (keyState.s) move.addScaledVector(fwd, -1); if (keyState.a) move.addScaledVector(right, -1); if (keyState.d) move.add(right); if (keyState.q || keyState.control) move.addScaledVector(up, -1); if (keyState.e) move.add(up);
      if (move.lengthSq() > 0) { move.normalize().multiplyScalar(moveSpeed); camera.position.add(move); orbit.target.add(move); applyOrbitToCamera(dt); }
    }
    devTickId = requestAnimationFrame(devTick);
  }

  // ============ Raycasting ============
  function raycastSelectable(mx, my) {
    if (!camera) return null;
    _reusableMouse.x = (mx / window.innerWidth) * 2 - 1;
    _reusableMouse.y = -(my / window.innerHeight) * 2 + 1;
    _reusableRaycaster.setFromCamera(_reusableMouse, camera);
    var targets = [];
    placedModels.forEach(function(m) { if (!m.native) targets.push(m.mesh); });
    placedLights.forEach(function(l) { targets.push(l.mesh); });
    var hits = _reusableRaycaster.intersectObjects(targets, true);
    if (hits.length > 0) {
      var obj = hits[0].object;
      while (obj && !obj.userData._devEntry) obj = obj.parent;
      return obj ? obj.userData._devEntry : null;
    }
    var nativeHits = _reusableRaycaster.intersectObjects(scene.children, true);
    for (var i = 0; i < nativeHits.length; i++) {
      var root = getNativeEditRoot(nativeHits[i].object);
      if (!root) continue;
      if (root === selectionBox || root.parent === selectionBox) continue;
      if (root.userData && root.userData._devLightId) continue;
      return makeNativeEntry(root);
    }
    return null;
  }

  function getNativeEditRoot(obj) {
    while (obj && obj !== scene) {
      if (obj.userData && obj.userData._devEntry) return obj;
      if (obj.userData && obj.userData.ductWallCollision) return null;
      if (obj.isMesh && !(obj.isLine || obj.isLineSegments || obj.isPoints)) return obj;
      obj = obj.parent;
    }
    return null;
  }

  function makeNativeEntry(obj) {
    if (!obj || obj === scene || obj === camera || obj === selectionBox) return null;
    if (obj.userData && obj.userData._devEntry) return obj.userData._devEntry;
    if (obj.isLight || obj.isCamera || obj.isHelper || obj.isLine || obj.isLineSegments || obj.isPoints) return null;
    // Use permanent objectId if explicitly set, otherwise build from scene graph path
    var permId = obj.userData && obj.userData.objectId;
    if (!permId) {
      // Build stable path-based ID: walk up to root, collecting names/indices
      var parts = [];
      var p = obj;
      while (p && p !== scene) {
        var name = (p.userData && p.userData.objectId) || p.name || '';
        if (!name && p.parent) {
          // Find index among siblings with same constructor
          var sibs = p.parent.children.filter(function(c) { return c.constructor === p.constructor; });
          var idx = sibs.indexOf(p);
          if (idx >= 0) name = p.constructor.name.replace('Mesh','M').replace('Group','G').replace('Object3D','O') + '[' + idx + ']';
        }
        if (name) parts.unshift(name);
        p = p.parent;
      }
      permId = parts.length > 0 ? parts.join('/') : ('NTV-' + (nextModelId++));
      // Truncate if too long
      if (permId.length > 60) permId = parts[parts.length-2] + '/' + parts[parts.length-1];
    }
    // If the permId already exists in placedModels, don't re-add
    for (var pi = 0; pi < placedModels.length; pi++) { if (placedModels[pi].id === permId) return placedModels[pi]; }
    var entry = {
      id: permId,
      type: 'model',
      native: true,
      mesh: obj,
      file: obj.name || (obj.parent && obj.parent.name) || '\u539f\u751f\u573a\u666f\u7269\u4f53',
      transform: {
        pos: obj.position.clone(),
        rot: obj.rotation.clone(),
        scale: obj.scale.x
      }
    };
    obj.userData._devEntry = entry;
    placedModels.push(entry);
    return entry;
  }

  function registerSceneObjectsForEditing() {
    updatePlacedModelsList();
  }
  function raycastPlacedModels(mx, my) { var hit = raycastSelectable(mx, my); return hit && hit.type === 'model' ? hit.mesh : null; }
  function raycastGroundAt(mx, my, y) { if (!camera) return null; _reusableMouse.x = (mx / window.innerWidth) * 2 - 1; _reusableMouse.y = -(my / window.innerHeight) * 2 + 1; _reusableRaycaster.setFromCamera(_reusableMouse, camera); dragPlane.set(new T.Vector3(0, 1, 0), -(y || 0)); var isect = new T.Vector3(); return _reusableRaycaster.ray.intersectPlane(dragPlane, isect) ? isect : null; }
  function raycastGroundOrModel(mx, my, modelMesh) { var point = raycastGroundAt(mx, my, modelMesh.position.y); return point ? { point: point } : null; }

  // ============ Selection ============
  function focusEntry(entry, preferredRadius) {
    if (!entry || !entry.mesh || !camera) return;
    entry.mesh.updateWorldMatrix(true, true);
    var box = new T.Box3().setFromObject(entry.mesh);
    var center = box.getCenter(new T.Vector3());
    var size = box.getSize(new T.Vector3());
    var maxDim = Math.max(size.x, size.y, size.z, 0.01);
    if (!isFinite(center.x) || !isFinite(center.y) || !isFinite(center.z)) center.copy(entry.mesh.getWorldPosition(new T.Vector3()));
    orbit.target.copy(center);
    orbit.spherical.radius = Math.max(1.2, Math.min(orbit.maxR, preferredRadius || maxDim * 2.6));
    applyOrbitToCamera(0.016);
  }

  function selectByEntry(entry, shouldFocus) { if (!entry) return; selectedModel = entry; ensureSelectionBox(); updateSelectionBox(); ensureIdLabel(); updateIdLabel(); updateTransformPanel(); updatePlacedModelsList(); if (shouldFocus) focusEntry(entry); }
  function selectModelById(id) { for (var i = 0; i < placedModels.length; i++) { if (placedModels[i].id === id) { selectByEntry(placedModels[i]); return; } } }
  function selectLightById(id) { for (var i = 0; i < placedLights.length; i++) { if (placedLights[i].id === id) { selectByEntry(placedLights[i]); return; } } }
  function deselectModel() { selectedModel = null; if (selectionBox) selectionBox.visible = false; removeIdLabel(); updateTransformPanel(); updatePlacedModelsList(); }
  function deleteSelectedModel() {
    if (!selectedModel) return;
    // Save undo snapshot before deleting
    var mesh = selectedModel.mesh;
    var undoData = {
      type: 'delete',
      meshData: {
        mesh: mesh,
        entry: selectedModel,
        type: selectedModel.type,
      }
    };
    // Remove from actual parent (handles nested objects in groups correctly)
    if (mesh) {
      if (mesh.parent) {
        mesh.parent.remove(mesh);
      } else {
        scene.remove(mesh);
      }
    }
    if (selectedModel.type === 'light') { if (selectedModel.light && selectedModel.light.target) scene.remove(selectedModel.light.target); var li = placedLights.indexOf(selectedModel); if (li >= 0) placedLights.splice(li, 1); showToast('灯光已删除 (Ctrl+Z 撤回)', 'warn'); }
    else { var idx = placedModels.indexOf(selectedModel); if (idx >= 0) placedModels.splice(idx, 1); showToast(selectedModel.native ? '原生物体已从场景移除 (Ctrl+Z 撤回)' : '模型已删除 (Ctrl+Z 撤回)', 'warn'); }
    pushUndo(undoData);
    deselectModel(); updatePlacedModelsList();
  }
  function nudgeModel(dx, dy, dz) {
    if (!selectedModel) return;
    var obj = selectedObject3D();
    // Capture snapshot before change for undo (merge with recent transform undo on same object)
    var now = Date.now();
    var lastUndo = undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
    if (!lastUndo || lastUndo.type !== 'transform' || lastUndo.id !== selectedModel.id || (now - lastUndo._time) > 500) {
      pushUndo({ type: 'transform', id: selectedModel.id, prev: snapshotEntry(selectedModel), _time: now });
    }
    // Apply nudge
    if (selectedModel.isBlockInstance) {
      if (selectedModel._rotateMode) { selectedModel.transform.rot.x += dx * 5; selectedModel.transform.rot.y += dy * 5; selectedModel.transform.rot.z += dz * 5; }
      else { selectedModel.transform.pos.x += dx; selectedModel.transform.pos.y += dy; selectedModel.transform.pos.z += dz; }
      applyBlockInstanceTransform(selectedModel);
    } else if (selectedModel._rotateMode) { obj.rotation.x += dx * 5; obj.rotation.y += dy * 5; obj.rotation.z += dz * 5; }
    else { obj.position.x += dx; obj.position.y += dy; obj.position.z += dz; }
    updateLightTarget(selectedModel); updateSelectionBox(); updateTransformPanelValues();
  }
  function ensureSelectionBox() { if (selectionBox) { scene.remove(selectionBox); if (selectionBox.geometry) selectionBox.geometry.dispose(); if (selectionBox.material) selectionBox.material.dispose(); selectionBox = null; } var geom = new T.BoxGeometry(1, 1, 1); var edges = new T.EdgesGeometry(geom); var mat = new T.LineBasicMaterial({ color: 0x00ff88, transparent: true, opacity: 0.85, depthTest: true, depthWrite: false }); selectionBox = new T.LineSegments(edges, mat); selectionBox.renderOrder = 9999; selectionBox.visible = false; scene.add(selectionBox); }
  function updateSelectionBox() { if (!selectionBox || !selectedModel) return; if (selectedModel.isBlockInstance) { selectionBox.position.copy(selectedModel.transform.pos); selectionBox.scale.set(0.38,0.38,0.38); selectionBox.visible = true; selectionBox.material.color.set(0x7ee7ff); selectionBox.material.opacity = 0.9; if (idLabel) updateIdLabel(); return; } var box = new T.Box3().setFromObject(selectedObject3D()); var size = box.getSize(new T.Vector3()); var center = box.getCenter(new T.Vector3()); selectionBox.position.copy(center); selectionBox.scale.set(Math.max(size.x,0.35),Math.max(size.y,0.35),Math.max(size.z,0.35)).multiplyScalar(1.08); selectionBox.visible = true; selectionBox.material.color.set(selectedModel.type === 'light' ? 0xffd166 : 0x00ff88); selectionBox.material.opacity = 0.85; if (idLabel) updateIdLabel(); }

  // ============ Floating ID Label ============
  function ensureIdLabel() {
    if (idLabel) return;
    // Create canvas texture for the label
    idLabelCanvas = document.createElement('canvas');
    idLabelCanvas.width = 512; idLabelCanvas.height = 128;
    var tex = new T.CanvasTexture(idLabelCanvas);
    tex.minFilter = T.LinearFilter; tex.magFilter = T.LinearFilter;
    var spriteMat = new T.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, transparent: true });
    idLabel = new T.Sprite(spriteMat);
    idLabel.scale.set(3.0, 0.75, 1);
    idLabel.renderOrder = 99999;
    idLabel.visible = false;
    scene.add(idLabel);
  }
  function drawIdLabel(text, colorHex) {
    if (!idLabelCanvas) return;
    var ctx = idLabelCanvas.getContext('2d');
    var w = idLabelCanvas.width, h = idLabelCanvas.height;
    ctx.clearRect(0, 0, w, h);
    // Background pill (scaled for 512x128 canvas)
    ctx.fillStyle = 'rgba(0,0,0,0.78)';
    var metricsApprox = text.length * 32;
    var bw = Math.max(160, metricsApprox + 80), bh = 80, cr = 30;
    var rx = (w - bw) / 2, ry = (h - bh) / 2;
    ctx.beginPath(); ctx.moveTo(rx + cr, ry); ctx.lineTo(rx + bw - cr, ry); ctx.arcTo(rx + bw, ry, rx + bw, ry + cr, cr); ctx.lineTo(rx + bw, ry + bh - cr); ctx.arcTo(rx + bw, ry + bh, rx + bw - cr, ry + bh, cr); ctx.lineTo(rx + cr, ry + bh); ctx.arcTo(rx, ry + bh, rx, ry + bh - cr, cr); ctx.lineTo(rx, ry + cr); ctx.arcTo(rx, ry, rx + cr, ry, cr); ctx.closePath();
    ctx.fill();
    // Border
    ctx.strokeStyle = colorHex || '#00ff88'; ctx.lineWidth = 5;
    ctx.stroke();
    // Text
    ctx.fillStyle = '#ffffff'; ctx.font = 'bold 32px "Consolas","Courier New",monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2, h / 2);
    // Update texture
    idLabel.material.map.needsUpdate = true;
  }
  function updateIdLabel() {
    if (!idLabel || !selectedModel) return;
    var obj = selectedObject3D(); if (!obj) return;
    // Position above object
    var box = new T.Box3().setFromObject(obj);
    var top = box.max.y;
    var centerX = (box.min.x + box.max.x) / 2;
    var centerZ = (box.min.z + box.max.z) / 2;
    idLabel.position.set(centerX, top + 0.65, centerZ);
    var idStr = String(selectedModel.id);
    var colorHex = selectedModel.type === 'light' ? '#ffd166' : '#00ff88';
    drawIdLabel(idStr, colorHex);
    idLabel.visible = true;
  }
  function removeIdLabel() {
    if (idLabel) { idLabel.visible = false; if (idLabel.material && idLabel.material.map) { idLabel.material.map.dispose(); } scene.remove(idLabel); if (idLabel.material) idLabel.material.dispose(); idLabel = null; idLabelCanvas = null; }
  }

  // ============ Model Library ============
  function loadModelLibrary() {
    if (location.protocol === 'file:') {
      modelLibrary = [];
      injectCustomBlocks();
      renderModelLibrary();
      populateCategories();
      showToast('请用启动网页.bat 打开，或访问 http://127.0.0.1:8000/index.html', 'warn');
      return;
    }
    // 仅在 localhost (http:) 时尝试 API；CDN (https:) 直接读静态清单文件
    if (location.protocol === 'http:') {
      fetch('/api/models/list')
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.ok && data.models) {
            modelLibrary = data.models;
            injectCustomBlocks();
            renderModelLibrary();
            populateCategories();
          }
        })
        .catch(function() { loadModelManifestFallback(); });
    } else {
      loadModelManifestFallback();
    }
    function loadModelManifestFallback() {
      fetch('assets/model_manifest.json')
        .then(function(r) { return r.text(); })
        .then(function(text) {
          try {
            var lines = text.trim().split('\n').filter(function(l) { return l.trim().length > 0; });
            modelLibrary = JSON.parse('[' + lines.join(',') + ']');
          } catch(e2) { modelLibrary = []; }
          injectCustomBlocks();
          renderModelLibrary();
          populateCategories();
        })
        .catch(function() {
          modelLibrary = [];
          injectCustomBlocks();
          renderModelLibrary();
        });
    }
  }

  function injectCustomBlocks() {
    // Add custom procedural blocks at the beginning so they appear first
    CUSTOM_BLOCKS.forEach(function(cb) {
      modelLibrary.unshift({
        file: cb.file,
        category: '自建模型',
        source: 'project-builtin',
        _custom: true,
        _geomKey: cb.geomKey,
        _displayName: cb.name,
        _icon: cb.icon
      });
    });
  }

  function populateCategories() {
    var sel = document.getElementById('dev-model-category');
    if (!sel) return;
    var cats = {};
    modelLibrary.forEach(function(m) { var c = m.category || 'Other'; cats[c] = (cats[c]||0)+1; });
    sel.innerHTML = '<option value="All">全部分类 (' + modelLibrary.length + ')</option>';
    // Sort: custom category first, then others alphabetically
    var catNames = Object.keys(cats).sort(function(a, b) {
      if (a === '自建模型') return -1;
      if (b === '自建模型') return 1;
      return a.localeCompare(b);
    });
    catNames.forEach(function(c) {
      var cnName = translateCategory(c);
      sel.innerHTML += '<option value="' + escAttr(c) + '">' + escHtml(cnName) + ' (' + cats[c] + ')</option>';
    });
  }

  function renderModelLibrary(filterCat, searchTerm) {
    var container = document.getElementById('dev-model-list');
    if (!container) return;
    var s = (searchTerm || '').toLowerCase();
    // Also match Chinese translated category name for search
    var filtered = modelLibrary.filter(function(m) {
      if (filterCat && filterCat !== 'All' && m.category !== filterCat) return false;
      if (s) {
        var cnCat = translateCategory(m.category || '').toLowerCase();
        var cnModelName = translateModelName(m.file); if (m.file.toLowerCase().indexOf(s) === -1 && cnCat.indexOf(s) === -1 && (cnModelName ? cnModelName.toLowerCase().indexOf(s) === -1 : true)) return false;
      }
      return true;
    });
    var display = filtered.slice(0, 100);
    var html = '';
    display.forEach(function(m) {
      var isCustom = m._custom;
      var cnName = translateModelName(m.file); var name = isCustom ? (m._displayName || m.file) : (cnName || m.file.replace('.glb','').replace(/[-_]/g,' '));
      if (name.length > 22) name = name.substring(0,20)+'..';
      var mIdx = modelLibrary.indexOf(m);
      var mdlId = mIdx >= 0 ? 'MDL-' + String(mIdx + 1).padStart(4,'0') : '';
      var icon = isCustom ? (m._icon || '🧱') : '📦';
      var cnCat = translateCategory(m.category || 'Other');
      html += '<div class="dev-model-item" data-file="'+escAttr(m.file)+'" title="'+escAttr(m.file)+'\n'+mdlId+' | '+escAttr(cnCat)+'">'+
        '<div class="dev-model-icon">'+icon+'</div>'+
        '<div class="dev-model-name">'+escHtml(name)+'</div>'+
        '<div class="dev-model-cat"><span style="color:#0f8;font-size:8px;">'+mdlId+'</span> '+escHtml(cnCat)+'</div></div>';
    });
    if (display.length === 0) html = '<div style="padding:16px;text-align:center;color:#556;">未找到模型</div>';
    else if (filtered.length > 100) html += '<div style="padding:6px;text-align:center;color:#556;font-size:9px;">显示前100个（共'+filtered.length+'个）— 请使用搜索缩小范围</div>';
    container.innerHTML = html;

    container.querySelectorAll('.dev-model-item').forEach(function(el) {
      el.addEventListener('click', function() {
        var file = el.getAttribute('data-file');
        placeModel(file);
        container.querySelectorAll('.dev-model-item').forEach(function(e){e.classList.remove('selected');});
        el.classList.add('selected');
      });
      el.addEventListener('dblclick', function() {
        var file = el.getAttribute('data-file');
        placeModel(file);
        setTimeout(function() {
          if (placedModels.length > 0) {
            var last = placedModels[placedModels.length-1];
            selectModelById(last.id);
            focusEntry(last, 3);
          }
        }, 150);
      });
    });
    var countEl = document.getElementById('dev-model-count');
    if (countEl) countEl.textContent = '显示 ' + display.length + ' / ' + modelLibrary.length + ' 个模型';
  }

  function getGLTFLoader() {
    if (window.THREE && window.THREE.GLTFLoader) return new THREE.GLTFLoader();
    return new T.GLTFLoader();
  }

  function placeModel(fileName) {
    if (!camera || !scene) return;

    // Check if this is a custom procedural block
    var customDef = null;
    for (var ci = 0; ci < CUSTOM_BLOCKS.length; ci++) {
      if (CUSTOM_BLOCKS[ci].file === fileName) { customDef = CUSTOM_BLOCKS[ci]; break; }
    }
    if (customDef) {
      placeCustomBlock(customDef);
      return;
    }

    // Calculate position in front of camera
    var fwd = new T.Vector3(); camera.getWorldDirection(fwd);
    var pos = camera.position.clone().addScaledVector(fwd, 5);

    if (loadedModelCache[fileName]) {
      createPlacedInstance(fileName, loadedModelCache[fileName], pos);
      return;
    }

    showToast('加载中：' + fileName.replace('.glb',''), 'info');
    var loader = getGLTFLoader();
    var path = 'assets/models_dev/' + encodeURIComponent(fileName);
    loader.load(
      path,
      function(gltf) {
        loadedModelCache[fileName] = gltf.scene;
        createPlacedInstance(fileName, gltf.scene, pos);
        showToast('已放置：' + fileName.replace('.glb',''), 'success');
      },
      undefined,
      function(err) {
        console.error('[DevMode] 模型加载失败:', fileName, err);
        showToast('模型加载失败', 'error');
      }
    );
  }

  function placeCustomBlock(customDef) {
    if (!camera || !scene || !T) return;
    // Get block geometries from the main scene if available
    var bs = 0.45; // default block size
    var cfg = window.__moonBuiltConfig;
    if (cfg) bs = cfg.blockSize || 0.45;

    // Build geometry based on key
    var geom;
    var b = bs;
    switch (customDef.geomKey) {
      case 'full': geom = new T.BoxGeometry(b*0.9, b*0.9, b*0.9); break;
      case 'slab': geom = new T.BoxGeometry(b*0.9, b*0.45, b*0.9); break;
      case 'pillar': geom = new T.BoxGeometry(b*0.45, b*0.9, b*0.45); break;
      case 'panel': geom = new T.BoxGeometry(b*0.9, b*0.9, b*0.22); break;
      case 'fence': geom = new T.BoxGeometry(b*0.2, b*0.9, b*0.2); break;
      case 'slabHalf': geom = new T.BoxGeometry(b*0.9, b*0.22, b*0.9); break;
      case 'grate': geom = new T.BoxGeometry(b*0.72, b*0.13, b*0.72); break;
      case 'wideSlab': geom = new T.BoxGeometry(b*1.8, b*0.45, b*1.4); break;
      case 'thinPanel': geom = new T.BoxGeometry(b*0.9, b*0.9, b*0.09); break;
      case 'beam': geom = new T.BoxGeometry(b*2.5, b*0.3, b*0.3); break;
      case 'ring': geom = new T.TorusGeometry(b*0.32, b*0.07, 6, 12); break;
      case 'cylThin': geom = new T.CylinderGeometry(b*0.14, b*0.14, b*0.7, 8); break;
      case 'cylWide': geom = new T.CylinderGeometry(b*0.35, b*0.35, b*0.8, 12); break;
      default: geom = new T.BoxGeometry(b*0.9, b*0.9, b*0.9);
    }

    // Use a pixel-style material matching the project aesthetic
    var canvas = document.createElement('canvas'); canvas.width = 16; canvas.height = 16;
    var ctx = canvas.getContext('2d');
    var baseR = 140 + Math.floor(Math.random() * 60);
    var baseG = 150 + Math.floor(Math.random() * 40);
    var baseB = 160 + Math.floor(Math.random() * 40);
    for (var px = 0; px < 16; px++) {
      for (var py = 0; py < 16; py++) {
        var noise = (Math.random() - 0.5) * 30;
        var cr = Math.max(0, Math.min(255, baseR + noise));
        var cg = Math.max(0, Math.min(255, baseG + noise));
        var cb = Math.max(0, Math.min(255, baseB + noise));
        if (px < 2 || py < 2 || px > 13 || py > 13) { cr = Math.max(0, cr - 40); cg = Math.max(0, cg - 40); cb = Math.max(0, cb - 40); }
        ctx.fillStyle = 'rgb(' + Math.round(cr) + ',' + Math.round(cg) + ',' + Math.round(cb) + ')';
        ctx.fillRect(px, py, 1, 1);
      }
    }
    var tex = new T.CanvasTexture(canvas);
    tex.magFilter = T.NearestFilter; tex.minFilter = T.NearestFilter;
    var mat = new T.MeshStandardMaterial({ map: tex, roughness: 0.7, metalness: 0.05 });
    var mesh = new T.Mesh(geom, mat);
    mesh.castShadow = true; mesh.receiveShadow = true;

    // Position in front of camera
    var fwd = new T.Vector3(); camera.getWorldDirection(fwd);
    var pos = camera.position.clone().addScaledVector(fwd, 5);
    mesh.position.copy(pos);

    // Auto-scale
    var box = new T.Box3().setFromObject(mesh);
    var size = box.getSize(new T.Vector3());
    var maxDim = Math.max(size.x, size.y, size.z, 0.01);
    var targetSize = 1.0;
    var autoScale = Math.max(0.05, Math.min(8, targetSize / maxDim));
    mesh.scale.setScalar(autoScale);

    // Build permanent ID
    var baseId = 'BLK-' + customDef.geomKey.toUpperCase();
    var instCount = 0;
    for (var pi = 0; pi < placedModels.length; pi++) {
      if (placedModels[pi].id && placedModels[pi].id.indexOf(baseId) === 0) instCount++;
    }
    var suffix = instCount > 0 ? String.fromCharCode(97 + instCount) : '';
    var permId = baseId + suffix;

    mesh.userData.objectId = permId;
    mesh.userData._fileName = customDef.file;

    var entry = {
      id: permId,
      type: 'model',
      native: false,
      mesh: mesh,
      file: customDef.file,
      transform: { pos: pos.clone(), rot: new T.Euler(0, 0, 0), scale: autoScale }
    };
    mesh.userData._devEntry = entry;
    placedModels.push(entry);
    scene.add(mesh);
    selectModelById(entry.id);
    updatePlacedModelsList();
    showToast('已放置：' + customDef._displayName, 'success');
  }

  function createPlacedInstance(fileName, template, position) {
    var clone = template.clone(true);
    clone.position.copy(position);

    // Auto-scale
    var box = new T.Box3().setFromObject(clone);
    var size = box.getSize(new T.Vector3());
    var maxDim = Math.max(size.x, size.y, size.z, 0.01);
    var targetSize = 1.8;
    var autoScale = Math.max(0.05, Math.min(8, targetSize / maxDim));
    clone.scale.setScalar(autoScale);

    clone.traverse(function(child) {
      if (child.isMesh) { child.castShadow = true; child.receiveShadow = true; }
    });

    // Build permanent ID: MDL-XXXX or MDL-XXXX-a/b/c for multiple instances
    var mdlIdx = -1;
    for (var mi = 0; mi < modelLibrary.length; mi++) {
      if (modelLibrary[mi].file === fileName) { mdlIdx = mi; break; }
    }
    var baseId = mdlIdx >= 0 ? 'MDL-' + String(mdlIdx + 1).padStart(4,'0') : 'MDL-' + fileName.replace(/[^a-zA-Z0-9]/g,'_').substring(0,20);
    // Check for existing instances with same base ID, append suffix
    var suffix = '';
    var instCount = 0;
    for (var pi = 0; pi < placedModels.length; pi++) {
      if (placedModels[pi].id && placedModels[pi].id.indexOf(baseId) === 0) instCount++;
    }
    if (instCount > 0) suffix = String.fromCharCode(97 + instCount); // a, b, c...
    var permId = baseId + suffix;

    clone.userData.objectId = permId;
    clone.userData._fileName = fileName;

    var entry = {
      id: permId,
      type: 'model',
      native: false,
      mesh: clone,
      file: fileName,
      transform: { pos: position.clone(), rot: new T.Euler(0,0,0), scale: autoScale }
    };
    clone.userData._devEntry = entry;
    clone.traverse(function(child) { child.userData._devEntry = entry; });
    placedModels.push(entry);
    scene.add(clone);
    selectModelById(entry.id);
    updatePlacedModelsList();
  }

  function updatePlacedModelsList() {
    var container = document.getElementById('dev-placed-list');
    if (!container) return;
    if (placedModels.length === 0 && placedLights.length === 0) {
      container.innerHTML = '<div style="padding:10px;text-align:center;color:#556;font-size:10px;">浏览模型库或添加灯光 → 点击放置</div>';
      var pc0 = document.getElementById('dev-placed-count'); if (pc0) pc0.textContent = '0';
      return;
    }
    var html = '';
    placedModels.forEach(function(m) {
      var n;
      // Check if custom block
      var isCustomBlock = false;
      if (m.file && m.file.indexOf('block_') === 0) {
        for (var ci = 0; ci < CUSTOM_BLOCKS.length; ci++) {
          if (CUSTOM_BLOCKS[ci].file === m.file) { n = CUSTOM_BLOCKS[ci]._displayName; isCustomBlock = true; break; }
        }
      }
      if (!n) n = (m.file || '原生场景物体').replace('.glb','').replace(/[-_]/g,' ');
      if (n.length>18) n=n.substring(0,16)+'..';
      var sel = selectedModel && selectedModel.type === 'model' && selectedModel.id === m.id;
      var icon = isCustomBlock ? '🧱 ' : (m.native ? '🧱 ' : '📦 ');
      html += '<div class="dev-placed-item'+(sel?' selected':'')+'" data-type="model" data-id="'+escAttr(String(m.id))+'"><span class="dev-placed-name"><b style="color:#0f8;font-size:9px;">'+escHtml(String(m.id))+'</b> '+icon+escHtml(n)+'</span><span class="dev-placed-actions"><button class="dev-btn-sm" data-act="focus" data-type="model" data-id="'+escAttr(String(m.id))+'" title="聚焦">⊙</button><button class="dev-btn-sm dev-btn-delete" data-act="delete" data-type="model" data-id="'+escAttr(String(m.id))+'" title="删除">×</button></span></div>';
    });
    placedLights.forEach(function(l) {
      var sel = selectedModel && selectedModel.type === 'light' && selectedModel.id === l.id;
      html += '<div class="dev-placed-item'+(sel?' selected':'')+'" data-type="light" data-id="'+escAttr(String(l.id))+'"><span class="dev-placed-name"><b style="color:#fd1;font-size:9px;">'+escHtml(String(l.id))+'</b> 💡 '+escHtml(l.name)+'</span><span class="dev-placed-actions"><button class="dev-btn-sm" data-act="focus" data-type="light" data-id="'+escAttr(String(l.id))+'" title="聚焦">⊙</button><button class="dev-btn-sm dev-btn-delete" data-act="delete" data-type="light" data-id="'+escAttr(String(l.id))+'" title="删除">×</button></span></div>';
    });
    container.innerHTML = html;
    var pc = document.getElementById('dev-placed-count'); if (pc) pc.textContent = placedModels.length + placedLights.length;
    container.querySelectorAll('.dev-placed-item').forEach(function(el) { el.addEventListener('click', function(e) { if (e.target.tagName === 'BUTTON') return; var id=el.getAttribute('data-id'); if(el.getAttribute('data-type')==='light') selectLightById(id); else selectModelById(id); }); });
    container.querySelectorAll('[data-act="focus"]').forEach(function(b) { b.addEventListener('click', function(e) { e.stopPropagation(); var id=b.getAttribute('data-id'); if(b.getAttribute('data-type')==='light') selectLightById(id); else selectModelById(id); if(selectedModel){ focusEntry(selectedModel); } }); });
    container.querySelectorAll('[data-act="delete"]').forEach(function(b) { b.addEventListener('click', function(e) { e.stopPropagation(); var id=b.getAttribute('data-id'); if(b.getAttribute('data-type')==='light') selectLightById(id); else selectModelById(id); deleteSelectedModel(); }); });
  }

  function updateTransformPanel() {
    var panel = document.getElementById('dev-transform-panel'); if (!panel) return;
    if (!selectedModel) {
      panel.innerHTML = '<div style="padding:10px;color:#556;font-size:10px;">选择模型或灯光进行变换<br>普通模式：拖动摆放，滚轮缩放<br>选中模型后 WSAD=上下左右 QE=旋转 JK=前后<br>按 8：自由视角 | 按 5：翻块 | 按 6：恢复<br>Ctrl+Z：撤回操作</div>';
      return;
    }
    var obj = selectedTransformView(selectedModel), p = obj.position, r = obj.rotation, scale = obj.scale.x;
    var isLight = selectedModel.type === 'light';
    var title = isLight ? selectedModel.name : (selectedModel.file || '原生场景物体').replace('.glb','');
    var isCustom = selectedModel.file && selectedModel.file.indexOf('block_') === 0;
    if (isCustom) {
      // Show a nice display name for custom blocks
      for (var ci = 0; ci < CUSTOM_BLOCKS.length; ci++) {
        if (CUSTOM_BLOCKS[ci].file === selectedModel.file) { title = CUSTOM_BLOCKS[ci]._displayName; break; }
      }
    }
    var idColor = isLight ? '#ffd166' : '#00ff88';
    var displayId = String(selectedModel.id);
    panel.innerHTML =
      // --- ID Badge row ---
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;padding:8px 10px;background:#0e0e1e;border:2px solid '+idColor+';border-radius:6px;">'+
        '<span style="font-size:11px;color:#888;">ID:</span>'+
        '<span style="font-size:16px;font-weight:bold;color:'+idColor+';font-family:Consolas,monospace;">'+escHtml(displayId)+'</span>'+
        '<span style="flex:1;"></span>'+
        '<span style="font-size:10px;color:#666;">'+(isLight ? '💡 灯光' : '📐 模型')+'</span>'+
      '</div>'+
      // --- Deformation Section (仅模型, 灯光不显示) ---
      (function() {
        if (isLight) return '';
        var d = selectedModel._deform;
        var statusText = getDeformStatusText(selectedModel);
        var statusColor = getDeformStatusColor(selectedModel);
        var hasFront = d && d.front;
        var hasBack = d && d.back;
        var currentState = d ? (d.state || 'front') : 'none';
        var isAnim = d && d.animating;
        return '<div style="margin-bottom:6px;padding:6px 8px;background:#0a0a18;border:1px solid '+statusColor+';border-radius:4px;">'+
          '<div style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">'+
            '<span style="font-size:9px;color:'+statusColor+';font-weight:bold;">'+escHtml(statusText)+'</span>'+
            (currentState==='front'?'<span style="font-size:7px;color:#4a4;background:#0a0;padding:1px 4px;border-radius:3px;">正面</span>':
             currentState==='back'?'<span style="font-size:7px;color:#48f;background:#008;padding:1px 4px;border-radius:3px;">背面</span>':'')+
            (isAnim?'<span style="font-size:7px;color:#fa0;animation:dev-pulse 0.5s infinite;">动画中...</span>':'')+
          '</div>'+
          '<div style="font-size:7px;color:#556;margin-top:2px;">F=设正面 B=设背面 G=翻转 X=清除</div>'+
        '</div>';
      })()+
      // --- Name ---
      '<div style="font-size:11px;margin-bottom:8px;color:#aac;"><b>'+escHtml(title)+'</b></div>'+
      // --- Help ---
      '<div style="font-size:9px;color:#556;margin-bottom:6px;">拖动=摆放 | Shift+拖动=上下 | 滚轮='+(isLight?'标记大小':'缩放')+' | R=旋转模式 | WSAD/QE/JK=微调 | Ctrl+Z=撤回 | F/B/G/X=变形</div>'+
      // --- XYZ ---
      '<div class="dev-transform-row"><span>X:</span><input type="number" step="0.1" id="dtf-px" value="'+p.x.toFixed(2)+'"><span>Y:</span><input type="number" step="0.1" id="dtf-py" value="'+p.y.toFixed(2)+'"><span>Z:</span><input type="number" step="0.1" id="dtf-pz" value="'+p.z.toFixed(2)+'"></div>'+
      // --- RX RY RZ ---
      '<div class="dev-transform-row"><span>RX:</span><input type="number" step="0.05" id="dtf-rx" value="'+r.x.toFixed(2)+'"><span>RY:</span><input type="number" step="0.05" id="dtf-ry" value="'+r.y.toFixed(2)+'"><span>RZ:</span><input type="number" step="0.05" id="dtf-rz" value="'+r.z.toFixed(2)+'"></div>'+
      // --- Scale or light params ---
      (isLight ? lightTransformHtml(selectedModel) : '<div class="dev-transform-row"><span>缩放:</span><input type="number" step="0.02" min="0.01" id="dtf-sc" value="'+scale.toFixed(2)+'"></div>')+
      // --- Buttons with unique IDs for direct binding ---
      '<div style="margin-top:8px;display:flex;gap:4px;flex-wrap:wrap;">'+
      '<button class="dev-btn-sm" id="dbtn-reset">🔄 重置</button>'+
      (!isLight ? '<button class="dev-btn-sm" id="dbtn-ground">⬇ 落地</button><button class="dev-btn-sm" id="dbtn-clone">📋 克隆</button>' : '')+
      '<button class="dev-btn-sm dev-btn-delete" id="dbtn-del">🗑 删除</button></div>';
    setTimeout(function(){ bindTransformInputs(selectedModel); }, 30);
  }
  function lightTransformHtml(entry) { var light = entry.light; return '<div class="dev-transform-row"><span>强度:</span><input type="number" step="0.2" min="0" id="dtf-li" value="'+light.intensity.toFixed(2)+'"><span>距离:</span><input type="number" step="1" min="0" id="dtf-ld" value="'+((light.distance||0).toFixed(1))+'"></div><div class="dev-transform-row"><span>颜色:</span><input type="color" id="dtf-lc" value="'+entry.color+'">'+(light.isSpotLight ? '<span>角度:</span><input type="number" step="0.05" min="0.05" max="1.55" id="dtf-la" value="'+light.angle.toFixed(2)+'">' : '')+'</div>'; }
  function bindTransformInputs(entry) {
    if (!entry) return; var obj = entry.isBlockInstance ? selectedTransformView(entry) : entry.mesh;
    var px=document.getElementById('dtf-px'), py=document.getElementById('dtf-py'), pz=document.getElementById('dtf-pz'), rx=document.getElementById('dtf-rx'), ry=document.getElementById('dtf-ry'), rz=document.getElementById('dtf-rz'), sc=document.getElementById('dtf-sc');
    function setIf(el, fn) { if (el) { el.oninput = function(){ fn(parseFloat(this.value)||0); updateSelectionBox(); }; } }
    function afterSet(){ if(entry.isBlockInstance) applyBlockInstanceTransform(entry); updateLightTarget(entry); }
    setIf(px,function(v){obj.position.x=v;afterSet();}); setIf(py,function(v){obj.position.y=v;afterSet();}); setIf(pz,function(v){obj.position.z=v;afterSet();}); setIf(rx,function(v){obj.rotation.x=v;afterSet();}); setIf(ry,function(v){obj.rotation.y=v;afterSet();}); setIf(rz,function(v){obj.rotation.z=v;afterSet();}); setIf(sc,function(v){ if(entry.isBlockInstance) entry.transform.scale=v; else obj.scale.setScalar(v); afterSet(); });
    if(entry.type==='light'){ var li=document.getElementById('dtf-li'),ld=document.getElementById('dtf-ld'),lc=document.getElementById('dtf-lc'),la=document.getElementById('dtf-la'); setIf(li,function(v){entry.light.intensity=v;}); setIf(ld,function(v){entry.light.distance=v;}); setIf(la,function(v){entry.light.angle=v;}); if(lc)lc.oninput=function(){entry.color=this.value;entry.light.color.set(this.value);updateLightHelperColor(entry);}; }
    // Undo: capture snapshot on focus, push on blur if value changed
    var allInputs = [px, py, pz, rx, ry, rz, sc].filter(Boolean);
    allInputs.forEach(function(inp) {
      var snapOnFocus = null;
      inp.onfocus = function() { snapOnFocus = snapshotEntry(entry); };
      inp.onblur = function() {
        if (snapOnFocus) {
          var curSnap = snapshotEntry(entry);
          if (curSnap && (Math.abs(curSnap.pos.x - snapOnFocus.pos.x) > 0.001 || Math.abs(curSnap.pos.y - snapOnFocus.pos.y) > 0.001 || Math.abs(curSnap.pos.z - snapOnFocus.pos.z) > 0.001 || Math.abs(curSnap.rot.x - snapOnFocus.rot.x) > 0.001 || Math.abs(curSnap.rot.y - snapOnFocus.rot.y) > 0.001 || Math.abs(curSnap.rot.z - snapOnFocus.rot.z) > 0.001 || Math.abs(curSnap.scale.x - snapOnFocus.scale.x) > 0.001)) {
            pushUndo({ type: 'transform', id: entry.id, prev: snapOnFocus, _time: Date.now() });
          }
        }
      };
    });
  }

  // Button action handlers (called by both delegation and direct onclick)
  function doTransformAction(action) {
    if (!selectedModel) return false;
    var entry = selectedModel;
    var obj = selectedObject3D();
    if (!obj || !entry) return false;

    if (action === 'reset') {
      obj.position.set(0, 0, 0);
      obj.rotation.set(0, 0, 0);
      if (entry.type === 'model') obj.scale.setScalar(entry.transform.scale);
      updateLightTarget(entry);
      updateSelectionBox();
      updateTransformPanel();
      showToast('模型已重置', 'info');
      return true;
    } else if (action === 'ground') {
      var cfg = window.__moonBuiltConfig;
      var groundY = cfg ? -cfg.height / 2 : -15;
      obj.position.y = groundY;
      updateSelectionBox();
      updateTransformPanelValues();
      showToast('已落到地面', 'info');
      return true;
    } else if (action === 'clone') {
      if (entry.native && entry.mesh && entry.mesh.isInstancedMesh) {
        showToast('无法克隆原生场景方块，请从模型库放置新模型', 'warn');
        return false;
      }
      cloneSelected();
      return true;
    } else if (action === 'delete') {
      if (entry.native && entry.mesh && entry.mesh.isInstancedMesh) {
        showToast('原生场景方块不可单独删除，请使用模型库中的模型', 'warn');
        return false;
      }
      deleteSelectedModel();
      return true;
    }
    return false;
  }

  // Delegated event handler for transform panel buttons (backup)
  function onTransformPanelClick(e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    if (action) doTransformAction(action);
  }

  // Set up delegated listener once
  var _transformPanelDelegated = false;
  function ensureTransformPanelDelegate() {
    if (_transformPanelDelegated) return;
    var panel = document.getElementById('dev-transform-panel');
    if (!panel) return;
    panel.addEventListener('click', onTransformPanelClick);
    _transformPanelDelegated = true;
  }
  function updateTransformPanelValues() { if(!selectedModel)return; var obj=selectedTransformView(selectedModel); [['dtf-px',obj.position.x],['dtf-py',obj.position.y],['dtf-pz',obj.position.z],['dtf-rx',obj.rotation.x],['dtf-ry',obj.rotation.y],['dtf-rz',obj.rotation.z],['dtf-sc',obj.scale.x]].forEach(function(pair){var el=document.getElementById(pair[0]); if(el&&document.activeElement!==el)el.value=Number(pair[1]).toFixed(2);}); }

  function cloneSelected() {
    if (!selectedModel || !selectedModel.mesh) return;
    var orig = selectedModel;
    var clone = orig.mesh.clone(true);
    clone.position.copy(orig.mesh.position).add(new T.Vector3(0.8, 0, 0.8));
    clone.rotation.copy(orig.mesh.rotation);
    clone.scale.copy(orig.mesh.scale);
    clone.traverse(function(c){if(c.isMesh){c.castShadow=true;c.receiveShadow=true;}});
    clone.userData._placedModelId = nextModelId;
    clone.userData._fileName = orig.file;
    var entry = {
      id: nextModelId, type: 'model', native: false, mesh: clone, file: orig.native ? '\u539f\u751f\u7269\u4f53\u514b\u9686' : orig.file,
      transform: { pos: clone.position.clone(), rot: clone.rotation.clone(), scale: clone.scale.x }
    };
    clone.userData._devEntry = entry;
    clone.traverse(function(child){ child.userData._devEntry = entry; });
    nextModelId++;
    placedModels.push(entry);
    scene.add(clone);
    selectModelById(entry.id);
    updatePlacedModelsList();
    // 克隆变形数据
    if (orig._deform) {
      var d = orig._deform;
      entry._deform = {
        front: d.front ? {
          pos: d.front.pos.clone(),
          rot: d.front.rot.clone(),
          scale: d.front.scale.clone()
        } : null,
        back: d.back ? {
          pos: d.back.pos.clone(),
          rot: d.back.rot.clone(),
          scale: d.back.scale.clone()
        } : null,
        state: d.state || 'front',
        animating: false,
        progress: 0,
        duration: d.duration || DEFORM_DEFAULT_DURATION
      };
    }
    pushUndo({ type: 'clone', cloneId: entry.id });
    showToast('模型已克隆 (Ctrl+Z 撤回)', 'success');
  }

  // ============ Light Placement ============
  function addDevLight(kind) {
    if (!scene || !camera) return;
    kind = kind || params.lightProfile || 'tree';
    var fwd = new T.Vector3(); camera.getWorldDirection(fwd);
    var pos = camera.position.clone().addScaledVector(fwd, 4);
    var entry = createDevLightEntry(kind, pos, '#ffe8aa', params.devLightIntensity || 8);
    placedLights.push(entry); scene.add(entry.mesh); selectByEntry(entry); updatePlacedModelsList(); showToast('已添加灯光：' + entry.name, 'success');
  }
  function createDevLightEntry(kind, position, color, intensity) {
    var group = new T.Group(); group.position.copy(position);
    var light, name;
    if (kind === 'single') { light = new T.SpotLight(color, intensity, params.devLightDistance, params.devLightAngle, params.devLightPenumbra, 1.1); name = '单束光'; }
    else if (kind === 'scatter') { light = new T.PointLight(color, intensity, params.devLightDistance, 1.4); name = '散射光'; }
    else { light = new T.SpotLight(color, intensity, params.devLightDistance, 0.85, 0.9, 1.25); name = '树影光'; }
    light.castShadow = true; light.position.set(0, 0, 0); group.add(light);
    var bulb = new T.Mesh(new T.SphereGeometry(0.22, 16, 12), new T.MeshBasicMaterial({ color: color, transparent: true, opacity: 0.9 })); group.add(bulb);
    var cone = new T.Mesh(new T.ConeGeometry(0.28, 0.65, 16), new T.MeshBasicMaterial({ color: color, wireframe: true, transparent: true, opacity: 0.35 })); cone.rotation.x = Math.PI / 2; cone.position.z = -0.45; group.add(cone);
    // Permanent ID: LIT-DEV-XXX using persistent counter
    var devLightIdx = nextLightId++;
    try { var saved = parseInt(localStorage.getItem('dev_nextLightId')||'0',10); if (saved > devLightIdx) { nextLightId = saved + 1; devLightIdx = saved; } } catch(e) {}
    try { localStorage.setItem('dev_nextLightId', String(devLightIdx + 1)); } catch(e) {}
    var permLightId = 'LIT-DEV-' + String(devLightIdx).padStart(3,'0');
    var entry = { id: permLightId, type: 'light', lightKind: kind, name: name, mesh: group, light: light, color: color, helperScale: 1 };
    group.userData._devEntry = entry; bulb.userData._devEntry = entry; cone.userData._devEntry = entry;
    if (light.target) { scene.add(light.target); updateLightTarget(entry); }
    return entry;
  }
  function updateLightTarget(entry) { if (!entry || entry.type !== 'light' || !entry.light || !entry.light.target) return; var dir = new T.Vector3(0, 0, -1).applyEuler(entry.mesh.rotation).normalize(); entry.light.target.position.copy(entry.mesh.position).addScaledVector(dir, 8); entry.light.target.updateMatrixWorld(); }
  function updateLightHelperColor(entry) { entry.mesh.traverse(function(o){ if(o.material && o.material.color) o.material.color.set(entry.color); }); }
  function clearAllLightsSilent() { while (placedLights.length > 0) { var l = placedLights.pop(); if (l.light && l.light.target) scene.remove(l.light.target); scene.remove(l.mesh); } }

  // ============ 参数面板 ============
  function renderParamPanel() {
    var panel = document.getElementById('dev-params-panel'); if (!panel) return;
    panel.innerHTML =
      '<div class="dev-param-group"><div class="dev-param-title">🌑 暗角</div>'+pSlider('中心大小','vignetteCenter',15,50,1)+pSlider('边缘暗度','vignetteStrength',0,1,0.01)+pColor('暗角色调','vignetteColor')+'</div>'+
      '<div class="dev-param-group"><div class="dev-param-title">🎨 背景</div>'+pColor('背景色','sceneBgColor')+'</div>'+
      '<div class="dev-param-group"><div class="dev-param-title">💡 全局光照</div>'+pSlider('环境光','ambientIntensity',0,15,0.05)+pSlider('半球光','hemiIntensity',0,8,0.05)+pSlider('主方向光','dirLightIntensity',0,25,0.1)+pSlider('补光','fillIntensity',0,18,0.1)+pSlider('边缘光','rimIntensity',0,15,0.1)+pSlider('月光','moonLightIntensity',0,180,1)+pSlider('底部光','bottomLightIntensity',0,140,1)+pSlider('曝光度','toneMappingExposure',0.05,8,0.05)+'</div>'+ 
      
      '<div class="dev-param-group"><div class="dev-param-title">🌑 阴影</div>'+pSlider('阴影精度','shadowSoftness',256,4096,256)+pSlider('阴影偏移','shadowBias',-0.005,0.005,0.0001)+'</div>'+
      '<div class="dev-param-group"><div class="dev-param-title">🌫️ 雾气</div>'+pSlider('相机远裁面','cameraFar',5,2000,5)+pSliderStepper('雾 near','fogNear',0,100,1)+pSliderStepper('雾 far','fogFar',0,100,1)+'</div>'+ 
      '<div class="dev-param-group"><div class="dev-param-title">🎥 板块定格视角</div>'+cameraPresetGroup('风','wind')+cameraPresetGroup('花','flower')+cameraPresetGroup('雪','snow')+cameraPresetGroup('月','moon')+'<button class="dev-btn" id="dev-copy-camera-presets">复制镜头参数</button></div>'+ 
      '<div class="dev-param-group"><div class="dev-param-title">❄️ 雪花</div>'+pSlider('大小','snowSize',0.01,2,0.01)+pSlider('速度','snowSpeed',0.001,0.25,0.001)+pSlider('透明度','snowOpacity',0.01,1,0.01)+'</div>'+ 
      '<div class="dev-param-group"><div class="dev-param-title">🔧 操作</div><button class="dev-btn" id="drst">重置所有参数</button><button class="dev-btn" id="dclr">清除模型和灯光</button><button class="dev-btn" id="dforg">看向原点</button><button class="dev-btn" id="dforc">看向圆柱中心</button></div>';
    panel.querySelectorAll('input[type="range"]').forEach(function(sl) { sl.addEventListener('input', function() { var k = sl.getAttribute('data-key'); params[k] = parseFloat(sl.value); applyParam(k, params[k]); var d = sl.parentElement.querySelector('.dev-param-value'); if (d) d.textContent = params[k]; var theme = sl.getAttribute('data-theme'); if (theme) previewCameraPreset(theme, true); }); });
    panel.querySelectorAll('input[type="color"]').forEach(function(ci) { ci.addEventListener('input', function() { var k = ci.getAttribute('data-key'); params[k] = ci.value; applyParam(k, ci.value); }); });
    panel.querySelectorAll('select[data-key]').forEach(function(sel) { sel.addEventListener('change', function(){ var k=sel.getAttribute('data-key'); params[k]=sel.value; applyParam(k, sel.value); }); });
    panel.querySelectorAll('.dev-step-btn').forEach(function(btn) { btn.addEventListener('click', function() { var k = btn.getAttribute('data-key'); var d = parseFloat(btn.getAttribute('data-delta')); var newVal = Math.max(0, Math.min(100, (params[k]||0) + d)); params[k] = newVal; applyParam(k, newVal); var row = btn.parentElement; var sl = row.querySelector('input[type="range"]'); var sp = row.querySelector('.dev-param-value'); if (sl) sl.value = newVal; if (sp) sp.textContent = newVal; }); });
    panel.querySelectorAll('.dev-camera-apply').forEach(function(btn) { btn.addEventListener('click', function() { previewCameraPreset(btn.getAttribute('data-theme')); }); });
    var ccp=document.getElementById('dev-copy-camera-presets'); if(ccp)ccp.onclick=copyCameraPresetParams;
    var br=document.getElementById('drst'); if(br)br.onclick=resetParams;
    var bc=document.getElementById('dclr'); if(bc)bc.onclick=function(){if(confirm('确认删除全部模型和灯光？')){clearAllModels();clearAllLightsSilent();updatePlacedModelsList();showToast('已清除','warn');}};
    var bf=document.getElementById('dforg'); if(bf)bf.onclick=function(){orbit.target.set(0,0,0);orbit.spherical.radius=12;applyOrbitToCamera(0.016);showToast('已看向原点','info');};
    var bfc=document.getElementById('dforc'); if(bfc)bfc.onclick=function(){orbit.target.set(0,0,0);orbit.spherical.radius=9;applyOrbitToCamera(0.016);showToast('已看向圆柱中心','info');};
  }

  function pSlider(label, key, min, max, step) {
    var v = params[key] !== undefined ? params[key] : ((min+max)/2);
    return '<div class="dev-param-row"><label>'+label+'</label><input type="range" min="'+min+'" max="'+max+'" step="'+step+'" value="'+v+'" data-key="'+key+'"><span class="dev-param-value">'+v+'</span></div>';
  }
  function pCameraSlider(label, key, min, max, step, theme) {
    var v = params[key] !== undefined ? params[key] : ((min+max)/2);
    return '<div class="dev-param-row"><label>'+label+'</label><input type="range" min="'+min+'" max="'+max+'" step="'+step+'" value="'+v+'" data-key="'+key+'" data-theme="'+theme+'"><span class="dev-param-value">'+v+'</span></div>';
  }
  function cameraPresetGroup(label, themeKey) {
    var keys = cameraPresetKeys[themeKey];
    if (!keys) return '';
    return '<div style="margin:6px 0 8px;padding:6px;border:1px solid rgba(255,255,255,0.06);border-radius:4px;background:rgba(255,255,255,0.02);">'+
      '<div style="font-size:10px;color:#9ab;margin-bottom:5px;letter-spacing:.8px;">'+label+' · '+themeKey.toUpperCase()+'</div>'+ 
      pCameraSlider('水平角',''+keys.angleOffset,-3.14,3.14,0.01,themeKey)+
      pCameraSlider('俯仰',''+keys.pitchAngle,-0.6,0.6,0.01,themeKey)+
      pCameraSlider('距离',''+keys.distance,5,16,0.1,themeKey)+
      pCameraSlider('高度',''+keys.heightBias,-5,7,0.1,themeKey)+
      '<button class="dev-btn dev-camera-apply" data-theme="'+themeKey+'" style="margin-top:4px;">跳转预览 '+label+'</button>'+ 
      '</div>';
  }
  function pSliderStepper(label, key, min, max, step) {
    var v = params[key] !== undefined ? params[key] : ((min+max)/2);
    return '<div class="dev-param-row"><label>'+label+'</label>'+
      '<button class="dev-step-btn" data-key="'+key+'" data-delta="-'+(step)+'">−</button>'+
      '<input type="range" min="'+min+'" max="'+max+'" step="'+step+'" value="'+v+'" data-key="'+key+'" style="flex:1;">'+
      '<button class="dev-step-btn" data-key="'+key+'" data-delta="'+(step)+'">+</button>'+
      '<span class="dev-param-value">'+v+'</span></div>';
  }
  function pColor(label, key) {
    return '<div class="dev-param-row"><label>'+label+'</label><input type="color" value="'+params[key]+'" data-key="'+key+'" style="width:36px;height:22px;"></div>';
  }
  function pSelect(label, key, options) {
    var html = '<div class="dev-param-row"><label>'+label+'</label><select data-key="'+key+'" style="flex:1;background:#141428;border:1px solid #444;color:#ddd;border-radius:3px;font-size:11px;padding:3px;">';
    options.forEach(function(o){ html += '<option value="'+o[0]+'"'+(params[key]===o[0]?' selected':'')+'>'+o[1]+'</option>'; });
    return html + '</select></div>';
  }

  function applyParam(key, value) {
    if (!scene) return;
    // Fast path: vignette don't need scene traversal
    if (key==='vignetteCenter'||key==='vignetteStrength'||key==='vignetteColor') { applyVignette(); return; }
    var dirIndex = 0, pointIndex = 0;
    scene.traverse(function(obj) {
      if (key==='ambientIntensity' && obj.isAmbientLight) obj.intensity = value;
      if (key==='hemiIntensity' && obj.isHemisphereLight) obj.intensity = value;
      if (obj.isDirectionalLight) { dirIndex++; if (key==='dirLightIntensity' && dirIndex===1) obj.intensity = value; if (key==='fillIntensity' && dirIndex===2) obj.intensity = value; if (key==='rimIntensity' && dirIndex===3) obj.intensity = value; if (key==='shadowBias' && obj.shadow) obj.shadow.bias = value; if (key==='shadowSoftness' && obj.shadow) { obj.shadow.mapSize.width = value; obj.shadow.mapSize.height = value; if (obj.shadow.map) obj.shadow.map.dispose(); obj.shadow.map = null; } }
      if (obj.isPointLight && !(obj.parent && obj.parent.userData && obj.parent.userData._devEntry)) { pointIndex++; if (key==='moonLightIntensity' && pointIndex===1) obj.intensity = value; if (key==='bottomLightIntensity' && pointIndex===2) obj.intensity = value; }
    });
    if (key==='sceneBgColor') scene.background = new T.Color(value);
    if (key==='toneMappingExposure' && moonRenderer) moonRenderer.toneMappingExposure = value;
    if (key==='cameraFar' && camera) { camera.far = value; camera.updateProjectionMatrix(); }
    if (key==='fogNear' && scene.fog) scene.fog.near = value;
    if (key==='fogFar' && scene.fog) scene.fog.far = value;
    if (key==='snowSize'||key==='snowSpeed'||key==='snowOpacity') applySnowParams();
    if (isCameraPresetParam(key)) applyCameraPresetParam(key, value);
  }

  function isCameraPresetParam(key) {
    for (var theme in cameraPresetKeys) {
      var map = cameraPresetKeys[theme];
      if (map.angleOffset === key || map.pitchAngle === key || map.distance === key || map.heightBias === key) return true;
    }
    return false;
  }

  function syncCameraParamsFromScene() {
    var presets = window.__moonThemeCameraPresets;
    if (!presets) return;
    Object.keys(cameraPresetKeys).forEach(function(theme) {
      var p = presets[theme], keys = cameraPresetKeys[theme];
      if (!p || !keys) return;
      params[keys.angleOffset] = p.angleOffset;
      params[keys.pitchAngle] = p.pitchAngle;
      params[keys.distance] = p.distance;
      params[keys.heightBias] = p.heightBias;
    });
  }

  function applyCameraPresetParam(key, value) {
    var presets = window.__moonThemeCameraPresets;
    if (!presets) return;
    Object.keys(cameraPresetKeys).forEach(function(theme) {
      var keys = cameraPresetKeys[theme], p = presets[theme];
      if (!p) return;
      if (keys.angleOffset === key) p.angleOffset = value;
      if (keys.pitchAngle === key) p.pitchAngle = value;
      if (keys.distance === key) p.distance = value;
      if (keys.heightBias === key) p.heightBias = value;
    });
    window.__moonThemeCameraPresetParams = window.__moonThemeCameraPresetParams || {};
    Object.keys(cameraPresetKeys).forEach(function(theme) {
      var keys = cameraPresetKeys[theme], p = presets[theme];
      window.__moonThemeCameraPresetParams[theme] = {
        angleOffset: p.angleOffset,
        pitchAngle: p.pitchAngle,
        distance: p.distance,
        heightBias: p.heightBias
      };
    });
  }

  function previewCameraPreset(theme, silent) {
    var presets = window.__moonThemeCameraPresets;
    var centers = window.__moonThemeCenters || { wind:0.125, flower:0.375, snow:0.625, moon:0.875 };
    if (!presets || !presets[theme]) return;
    if (devMode && camera && T) {
      var p = presets[theme];
      var sectionY = { wind: [-6,-3], flower: [0,3], snow: [6,9], moon: [11.5,15] };
      var range = sectionY[theme] || [0,0];
      var lookY = (range[0] + range[1]) / 2 + p.pitchAngle * 2.5;
      var angle = (centers[theme] || 0) * Math.PI * 2 + p.angleOffset;
      camera.position.set(Math.cos(angle) * p.distance, lookY + p.heightBias, Math.sin(angle) * p.distance);
      orbit.target.set(0, lookY, 0);
      camera.lookAt(orbit.target);
      captureOrbitFromCamera();
    } else if (scrollCtrl && scrollCtrl.scrollToTheme) scrollCtrl.scrollToTheme(theme);
    else {
      var spacer = document.querySelector('.scroll-spacer');
      var maxScroll = spacer ? Math.max(0, spacer.offsetHeight - window.innerHeight) : 0;
      window.scrollTo({ top: Math.round((centers[theme] || 0) * maxScroll), behavior: 'auto' });
    }
    if (!silent) showToast('已预览 '+theme+' 定格视角','info');
  }

  function copyCameraPresetParams() {
    var out = {};
    Object.keys(cameraPresetKeys).forEach(function(theme){
      var keys = cameraPresetKeys[theme];
      out[theme] = {
        angleOffset: params[keys.angleOffset],
        pitchAngle: params[keys.pitchAngle],
        distance: params[keys.distance],
        heightBias: params[keys.heightBias]
      };
    });
    var text = JSON.stringify(out, null, 2);
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function(){ showToast('镜头参数已复制','info'); }).catch(function(){ console.log(text); showToast('复制失败，已输出到控制台','warn'); });
    else { console.log(text); showToast('浏览器不支持复制，已输出到控制台','warn'); }
  }

  function applyVignette() {
    var el = document.getElementById('vignette');
    if (!el) return;
    el.style.setProperty('--vig-center', params.vignetteCenter + '%');
    el.style.setProperty('--vig-strength', params.vignetteStrength);
    // Parse hex color to RGB components
    var hex = (params.vignetteColor || '#000000').replace('#','');
    var r = parseInt(hex.substring(0,2), 16);
    var g = parseInt(hex.substring(2,4), 16);
    var b = parseInt(hex.substring(4,6), 16);
    el.style.setProperty('--vig-r', r);
    el.style.setProperty('--vig-g', g);
    el.style.setProperty('--vig-b', b);
  }

  function applySnowParams() {
    var ap = window.__moonAmbientParticles;
    if (ap && ap.snow && ap.snow.material) {
      ap.snow.material.size = params.snowSize;
      ap.snow.material.opacity = params.snowOpacity;
    }
    var sp = window.__moonShredderParticles;
    if (sp && sp.material) {
      sp.material.size = params.snowSize * 1.2;
      sp.material.opacity = params.snowOpacity;
    }
  }

  function resetParams() {
    var def = {
      vignetteCenter:40,vignetteStrength:1,vignetteColor:'#040911',ambientIntensity:1.0,dirLightIntensity:25,
      fillIntensity:0,rimIntensity:0,moonLightIntensity:180,bottomLightIntensity:0,
      snowSize:0.16,snowSpeed:0.012,snowOpacity:0.7,toneMappingExposure:0.3,sceneBgColor:'#12182c',hemiIntensity:0,lightProfile:'tree',shadowSoftness:4096,shadowBias:0.001,cameraFar:1000,fogNear:6,fogFar:17,devLightIntensity:8,devLightDistance:32,devLightAngle:0.5,devLightPenumbra:0.55,
	      windAngleOffset:0.75,windPitchAngle:-0.02,windDistance:8.7,windHeightBias:0,
	      flowerAngleOffset:-3.14,flowerPitchAngle:0,flowerDistance:8.6,flowerHeightBias:0,
	      snowAngleOffset:-1.77,snowPitchAngle:-0.4,snowDistance:7.9,snowHeightBias:2.2,
	      moonAngleOffset:0.22,moonPitchAngle:0.35,moonDistance:9.3,moonHeightBias:-1.8
    };
    Object.keys(def).forEach(function(k){params[k]=def[k];applyParam(k,def[k]);});
    renderParamPanel();
    showToast('参数已重置为默认值','info');
  }

  function clearAllModels() {
    // 清除所有变形动画
    deformAnimations.length = 0;
    for (var i = placedModels.length - 1; i >= 0; i--) {
      var m = placedModels[i];
      if (m.native) continue;
      scene.remove(m.mesh);
      placedModels.splice(i, 1);
    }
    deselectModel();updatePlacedModelsList();updateTransformPanel();
  }

  // ============ Save / Load ============
  function makePlanData() {
    return {
      version:'1.0',timestamp:new Date().toISOString(),
      params: JSON.parse(JSON.stringify(params)),
      camera: {
        target:{x:orbit.target.x,y:orbit.target.y,z:orbit.target.z},
        spherical:{radius:orbit.spherical.radius,phi:orbit.spherical.phi,theta:orbit.spherical.theta}
      },
      models:placedModels.filter(function(m){return !m.native;}).map(function(m){
        var obj = {
          file:m.file,
          position:{x:m.mesh.position.x,y:m.mesh.position.y,z:m.mesh.position.z},
          rotation:{x:m.mesh.rotation.x,y:m.mesh.rotation.y,z:m.mesh.rotation.z},
          scale:m.mesh.scale.x
        };
        // 序列化变形数据
        if (m._deform) {
          obj._deform = {
            front: m._deform.front ? {
              pos: {x:m._deform.front.pos.x,y:m._deform.front.pos.y,z:m._deform.front.pos.z},
              rot: {x:m._deform.front.rot.x,y:m._deform.front.rot.y,z:m._deform.front.rot.z},
              scale: m._deform.front.scale.x
            } : null,
            back: m._deform.back ? {
              pos: {x:m._deform.back.pos.x,y:m._deform.back.pos.y,z:m._deform.back.pos.z},
              rot: {x:m._deform.back.rot.x,y:m._deform.back.rot.y,z:m._deform.back.rot.z},
              scale: m._deform.back.scale.x
            } : null,
            state: m._deform.state || 'front',
            duration: m._deform.duration || DEFORM_DEFAULT_DURATION
          };
        }
        return obj;
      }),
      lights:placedLights.map(function(l){return{
        kind:l.lightKind,name:l.name,color:l.color,intensity:l.light.intensity,distance:l.light.distance||0,angle:l.light.angle||0.5,
        position:{x:l.mesh.position.x,y:l.mesh.position.y,z:l.mesh.position.z},
        rotation:{x:l.mesh.rotation.x,y:l.mesh.rotation.y,z:l.mesh.rotation.z},helperScale:l.helperScale||1
      };})
    };
  }

  function savePlan(name) {
    if (!name) { name = prompt('方案名称：','方案_'+new Date().toISOString().replace(/[:.]/g,'-').substring(0,16)); if (!name) return; }
    var data = makePlanData();
    fetch('/api/plans',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name,data:data})})
    .then(function(r){return r.json();})
    .then(function(d){if(d.ok){showToast('已保存：'+d.name,'success');loadPlanList();}else{showToast('保存失败：'+d.error,'error');}})
    .catch(function(){var blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name+'.json';a.click();showToast('已下载（服务器不可用）','warn');});
  }

  function loadPlan(name) {
    if (!name) return;
    showToast('加载中：'+name,'info');
    fetch('/api/plans/load?name='+encodeURIComponent(name))
    .then(function(r){return r.json();})
    .then(function(d){if(d.ok){applyPlanData(d.data);showToast('已加载：'+d.name,'success');}else{showToast('加载失败：'+d.error,'error');}})
    .catch(function(err){showToast('加载失败','error');});
  }

  function applyPlanData(data) {
    if (!data) return;
    // Params
    if (data.params) { Object.keys(data.params).forEach(function(k){params[k]=data.params[k];applyParam(k,params[k]);}); renderParamPanel(); }
    // Camera
    if (data.camera) {
      if (data.camera.target) orbit.target.set(data.camera.target.x,data.camera.target.y,data.camera.target.z);
      if (data.camera.spherical) { orbit.spherical.radius=data.camera.spherical.radius; orbit.spherical.phi=data.camera.spherical.phi; orbit.spherical.theta=data.camera.spherical.theta; }
    }
    // Models and lights
    clearAllModelsSilent();
    clearAllLightsSilent();
    if (data.models && data.models.length > 0) {
      var remaining = data.models.length;
      data.models.forEach(function(md) {
        var fn = md.file, pos = new T.Vector3(md.position.x,md.position.y,md.position.z);
        var rot = md.rotation ? new T.Euler(md.rotation.x,md.rotation.y,md.rotation.z) : new T.Euler(0,0,0);
        var sc = md.scale || 1;
        function place(tpl) {
          var c = tpl.clone(true); c.position.copy(pos); c.rotation.copy(rot); c.scale.setScalar(sc);
          c.traverse(function(ch){if(ch.isMesh){ch.castShadow=true;ch.receiveShadow=true;}});
          c.userData._placedModelId=nextModelId; c.userData._fileName=fn;
          var newEntry = {id:nextModelId,mesh:c,file:fn,transform:{pos:pos.clone(),rot:rot.clone(),scale:sc}};
          placedModels.push(newEntry);
          // 恢复变形数据
          if (md._deform) {
            var latest = placedModels[placedModels.length - 1];
            if (latest && latest.mesh) {
              latest._deform = {
                front: md._deform.front ? {
                  pos: new T.Vector3(md._deform.front.pos.x, md._deform.front.pos.y, md._deform.front.pos.z),
                  rot: new T.Euler(md._deform.front.rot.x, md._deform.front.rot.y, md._deform.front.rot.z),
                  scale: new T.Vector3(md._deform.front.scale, md._deform.front.scale, md._deform.front.scale)
                } : null,
                back: md._deform.back ? {
                  pos: new T.Vector3(md._deform.back.pos.x, md._deform.back.pos.y, md._deform.back.pos.z),
                  rot: new T.Euler(md._deform.back.rot.x, md._deform.back.rot.y, md._deform.back.rot.z),
                  scale: new T.Vector3(md._deform.back.scale, md._deform.back.scale, md._deform.back.scale)
                } : null,
                state: md._deform.state || 'front',
                animating: false,
                progress: md._deform.state === 'back' ? 1 : 0,
                duration: md._deform.duration || DEFORM_DEFAULT_DURATION
              };
              // 如果保存时是背面状态，将模型应用到背面位置
              if (md._deform.state === 'back' && latest._deform.back) {
                latest.mesh.position.copy(latest._deform.back.pos);
                latest.mesh.rotation.copy(latest._deform.back.rot);
                latest.mesh.scale.copy(latest._deform.back.scale);
              }
            }
          }
          nextModelId++; scene.add(c); remaining--; if(remaining===0){updatePlacedModelsList();updateTransformPanel();}
        }
        if (loadedModelCache[fn]) { place(loadedModelCache[fn]); }
        else {
          var loader = getGLTFLoader();
          loader.load('assets/models_dev/'+encodeURIComponent(fn),function(gltf){loadedModelCache[fn]=gltf.scene;place(gltf.scene);},undefined,function(){remaining--;});
        }
      });
      setTimeout(function(){updatePlacedModelsList();updateTransformPanel();},2500);
    }
    if (data.lights && data.lights.length > 0) {
      data.lights.forEach(function(ld){
        var pos = new T.Vector3(ld.position.x, ld.position.y, ld.position.z);
        var entry = createDevLightEntry(ld.kind || 'tree', pos, ld.color || '#ffe8aa', ld.intensity || 8);
        if (ld.rotation) entry.mesh.rotation.set(ld.rotation.x, ld.rotation.y, ld.rotation.z);
        if (ld.distance !== undefined) entry.light.distance = ld.distance;
        if (ld.angle && entry.light.isSpotLight) entry.light.angle = ld.angle;
        entry.helperScale = ld.helperScale || 1; entry.mesh.scale.setScalar(entry.helperScale);
        updateLightTarget(entry);
        placedLights.push(entry); scene.add(entry.mesh);
      });
      updatePlacedModelsList(); updateTransformPanel();
    }
  }

  function clearAllModelsSilent() { for (var i = placedModels.length - 1; i >= 0; i--) { var m = placedModels[i]; if (m.native) continue; scene.remove(m.mesh); placedModels.splice(i, 1); } deselectModel(); }

  function deletePlan(name) {
    if(!confirm('确认删除方案 "'+name+'"？')) return;
    fetch('/api/plans?name='+encodeURIComponent(name),{method:'DELETE'})
    .then(function(r){return r.json();}).then(function(d){if(d.ok){showToast('已删除','info');loadPlanList();}}).catch(function(){showToast('删除失败','error');});
  }

  function loadPlanList() {
    fetch('/api/plans').then(function(r){return r.json();}).then(function(d){if(d.ok)renderPlanList(d.plans||[]);}).catch(function(){});
  }

  function renderPlanList(plans) {
    var c = document.getElementById('dev-plan-list'); if (!c) return;
    if (plans.length===0) { c.innerHTML='<div style="padding:10px;text-align:center;color:#556;font-size:10px;">暂无保存的方案</div>'; return; }
    var h='';
    plans.forEach(function(p){h+='<div class="dev-plan-item"><div class="dev-plan-info"><div class="dev-plan-name">📁 '+escHtml(p.name)+'</div><div class="dev-plan-date">'+new Date(p.modified).toLocaleString()+' · '+(p.size/1024).toFixed(1)+' KB</div></div><div class="dev-plan-actions"><button class="dev-btn-sm dev-btn-load" data-name="'+escAttr(p.name)+'">加载</button><button class="dev-btn-sm dev-btn-delete" data-name="'+escAttr(p.name)+'">🗑</button></div></div>';});
    c.innerHTML=h;
    c.querySelectorAll('.dev-btn-load').forEach(function(b){b.onclick=function(){loadPlan(b.getAttribute('data-name'));};});
    c.querySelectorAll('.dev-btn-delete').forEach(function(b){b.onclick=function(){deletePlan(b.getAttribute('data-name'));};});
  }

  // ============ UI ============
  function createDevUI() {
    var ex = document.getElementById('dev-panel'); if (ex) ex.remove();
    devPanel = document.createElement('div');
    devPanel.id = 'dev-panel';
    devPanel.innerHTML =
      '<div class="dev-panel-header">'+
        '<div class="dev-panel-title">🛠 开发者模式</div>'+
        '<div class="dev-panel-tabs">'+
          '<button class="dev-tab active" data-tab="models">📦 模型</button>'+
          '<button class="dev-tab" data-tab="params">⚙️ 参数</button>'+
          '<button class="dev-tab" data-tab="plans">💾 方案</button>'+
        '</div>'+
        '<button class="dev-panel-collapse-btn" title="折叠/展开">◀</button>'+
        '<button class="dev-panel-close">×</button>'+
      '</div>'+
      '<div class="dev-panel-body">'+
        '<div class="dev-tab-content active" id="dev-tab-models">'+
          '<div class="dev-section"><div class="dev-section-title">📚 模型库（'+modelLibrary.length+' 个模型）</div>'+
            '<div style="display:flex;gap:3px;margin-bottom:6px;">'+
              '<input id="dev-model-search" placeholder="🔍 搜索模型..." style="flex:1;padding:4px 6px;background:#141428;border:1px solid #333;color:#bbb;border-radius:3px;font-size:10px;">'+
              '<select id="dev-model-category" style="padding:3px 4px;background:#141428;border:1px solid #333;color:#bbb;border-radius:3px;font-size:10px;max-width:110px;"><option>全部分类</option></select>'+
            '</div>'+
            '<div class="dev-model-count" id="dev-model-count"></div>'+
            '<div class="dev-model-grid" id="dev-model-list"></div>'+
          '</div>'+
          '<div class="dev-section"><div class="dev-section-title">📍 已放置（<span id="dev-placed-count">0</span>）</div><div id="dev-placed-list"></div></div>'+
          '<div class="dev-section" id="dev-transform-panel"></div>'+
        '</div>'+
        '<div class="dev-tab-content" id="dev-tab-params"><div id="dev-params-panel"></div></div>'+
        '<div class="dev-tab-content" id="dev-tab-plans">'+
          '<div class="dev-section"><div class="dev-section-title">💾 保存方案</div>'+
            '<div style="display:flex;gap:4px;"><input id="dev-plan-name" placeholder="方案名称..." style="flex:1;padding:5px 8px;background:#141428;border:1px solid #444;color:#bbb;border-radius:3px;font-size:11px;"><button class="dev-btn" id="dev-btn-save">保存</button></div>'+
          '</div>'+
          '<div class="dev-section"><div class="dev-section-title">📁 已保存方案</div><div id="dev-plan-list"></div></div>'+
          '<div class="dev-section"><div class="dev-section-title">📋 导入/导出</div>'+
            '<div style="display:flex;gap:4px;"><button class="dev-btn" id="dev-btn-export">导出 JSON</button><button class="dev-btn" id="dev-btn-import">导入 JSON</button></div>'+
            '<input type="file" id="dev-import-file" accept=".json" style="display:none;">'+
          '</div>'+
        '</div>'+
      '</div>';
    document.body.appendChild(devPanel);

    // Tab switching
    devPanel.querySelectorAll('.dev-tab').forEach(function(t){
      t.onclick=function(){
        var tn=t.getAttribute('data-tab');
        devPanel.querySelectorAll('.dev-tab').forEach(function(x){x.classList.remove('active');});
        t.classList.add('active');
        devPanel.querySelectorAll('.dev-tab-content').forEach(function(x){x.classList.remove('active');});
        var ct=document.getElementById('dev-tab-'+tn); if(ct)ct.classList.add('active');
      };
    });
    devPanel.querySelector('.dev-panel-close').onclick = function(){ if(devMode)toggleDevMode(); };
    devPanel.querySelector('.dev-panel-collapse-btn').onclick = function(){
      var collapsed = devPanel.classList.toggle('collapsed');
      var btn = devPanel.querySelector('.dev-panel-collapse-btn');
      if (btn) btn.textContent = collapsed ? '▶' : '◀';
    };

    // Search
    var si=document.getElementById('dev-model-search'); if(si)si.oninput=function(){var cat=document.getElementById('dev-model-category');renderModelLibrary(cat?cat.value:'All',si.value);};
    var cs=document.getElementById('dev-model-category'); if(cs)cs.onchange=function(){var s=document.getElementById('dev-model-search');renderModelLibrary(cs.value,s?s.value:'');};

    // Save btn
    var sb=document.getElementById('dev-btn-save'); if(sb)sb.onclick=function(){var n=document.getElementById('dev-plan-name');savePlan(n?n.value.trim():'');};

    // Export
    var eb=document.getElementById('dev-btn-export'); if(eb)eb.onclick=function(){var d=makePlanData();var blob=new Blob([JSON.stringify(d,null,2)],{type:'application/json'});var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='方案_'+new Date().toISOString().replace(/[:.]/g,'-').substring(0,16)+'.json';a.click();showToast('方案已导出','success');};

    // Import
    var ib=document.getElementById('dev-btn-import'); var fi=document.getElementById('dev-import-file');
    if(ib&&fi){ib.onclick=function(){fi.click();};fi.onchange=function(){var f=fi.files[0];if(!f)return;var r=new FileReader();r.onload=function(e){try{applyPlanData(JSON.parse(e.target.result));showToast('方案已导入','success');}catch(err){showToast('文件格式无效','error');}};r.readAsText(f);fi.value='';};}
  }

  // ============ Toast ============
  var toastTimer = null;
  function showToast(msg, type) {
    var t = document.getElementById('dev-toast');
    if (!t) { t = document.createElement('div'); t.id = 'dev-toast'; t.style.cssText='position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:9999;padding:7px 18px;border-radius:18px;font-size:12px;pointer-events:none;transition:all 0.3s;opacity:0;font-family:system-ui,sans-serif;letter-spacing:0.3px;'; document.body.appendChild(t); }
    var cols={info:'rgba(15,20,35,0.92)',success:'rgba(10,35,20,0.92)',warn:'rgba(35,25,10,0.92)',error:'rgba(35,10,10,0.92)'};
    t.style.background=cols[type]||cols.info; t.style.border='1px solid '+(type==='error'?'#844':type==='success'?'#484':type==='warn'?'#864':'#446');
    t.style.color='#ccc'; t.textContent=msg; t.style.opacity='1';
    clearTimeout(toastTimer); toastTimer=setTimeout(function(){t.style.opacity='0';},2200);
  }

  // ============ Helpers ============
  function escHtml(s) { var d=document.createElement('div');d.textContent=s;return d.innerHTML; }
  function escAttr(s) { return s.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'<').replace(/>/g,'>'); }

  // ============ Scene hook ============
  function patchScrollController() {
    if (!scrollCtrl || scrollCtrl.update._patched) return;
    var orig = scrollCtrl.update;
    scrollCtrl.update = function(dt) { if (!scrollCtrl._devModePaused) orig.call(scrollCtrl, dt); };
    scrollCtrl.update._patched = true;
  }

  // ============ Init ============
  function setup() {
    if (setupDone) return;
    setupDone = true;

    // 注入变形动画CSS
    if (!document.getElementById('dev-deform-style')) {
      var ds = document.createElement('style');
      ds.id = 'dev-deform-style';
      ds.textContent = '@keyframes dev-pulse{0%,100%{opacity:1}50%{opacity:0.4}}';
      document.head.appendChild(ds);
    }

    // Initialize orbit with T available
    orbit = {
      target: new T.Vector3(0, -3, 0),
      spherical: { radius: 10.4, phi: 1.0, theta: -0.14 },
      minR: 0.15, maxR: 200,
      rotateSpeed: 0.0035,
      panSpeed: 0.008,
      zoomSpeed: 0.07,
      mouse: { left: false, middle: false, right: false, lastX: 0, lastY: 0 },
      keys: {},
    };
    // Initialize dragPlane with T available
    dragPlane = new T.Plane(new T.Vector3(0, 1, 0), 0);
    _reusableRaycaster = new T.Raycaster();
    _reusableMouse = new T.Vector2();

    patchScrollController();
    syncCameraParamsFromScene();
    createDevUI();

    // ===== Persistent event delegation on devPanel for transform buttons =====
    // This handler survives all innerHTML changes because devPanel never gets recreated.
    devPanel.addEventListener('click', function(e) {
      var btn = e.target.closest('button');
      if (!btn) return;
      var bid = btn.id;
      // Only handle transform panel action buttons
      if (!bid || ['dbtn-reset','dbtn-ground','dbtn-clone','dbtn-del'].indexOf(bid) === -1) return;
      e.stopPropagation();
      if (!selectedModel) return;
      var entry = selectedModel;
      var obj = selectedObject3D();
      if (!obj || !entry) return;

      if (bid === 'dbtn-reset') {
        pushUndo({ type: 'transform', id: entry.id, prev: snapshotEntry(entry), _time: Date.now() });
        obj.position.set(0, 0, 0);
        obj.rotation.set(0, 0, 0);
        if (entry.type === 'model') obj.scale.setScalar(entry.transform.scale);
        updateLightTarget(entry);
        updateSelectionBox();
        updateTransformPanel();
        showToast('模型已重置 (Ctrl+Z 撤回)', 'info');
      } else if (bid === 'dbtn-ground') {
        pushUndo({ type: 'transform', id: entry.id, prev: snapshotEntry(entry), _time: Date.now() });
        var cfg = window.__moonBuiltConfig;
        var groundY = cfg ? -cfg.height / 2 : -15;
        obj.position.y = groundY;
        updateSelectionBox();
        updateTransformPanelValues();
        showToast('已落到地面 (Ctrl+Z 撤回)', 'info');
      } else if (bid === 'dbtn-clone') {
        cloneSelected();
      } else if (bid === 'dbtn-del') {
        deleteSelectedModel();
      }
    });

    renderParamPanel();
    updatePlacedModelsList();
    updateTransformPanel();
    loadModelLibrary();
    loadPlanList();

    if (pendingToggle) { pendingToggle = false; setTimeout(toggleDevMode, 0); }

    // Retroactively tag key scene objects with permanent IDs
    tagSceneObjects();

    // Hint
    var hint = document.createElement('div');
    hint.style.cssText = 'position:fixed;bottom:80px;left:50%;transform:translateX(-50%);z-index:5;font-size:10px;color:rgba(255,255,255,0.25);letter-spacing:1.2px;pointer-events:none;transition:opacity 1.5s;';
    hint.textContent = '按 [9] 进入开发者模式 | 5翻块 6恢复 | WSAD/QE/JK微调 | Ctrl+Z撤回';
    document.body.appendChild(hint);
    setTimeout(function(){ hint.style.opacity='0'; setTimeout(function(){ if(hint.parentNode) hint.remove(); }, 1500); }, 10000);

    console.log('%c[DevMode] 就绪 %c| 按9进入 | 🛠 相机控制 | 📦 790个模型 | 💾 方案存取',
      'color:#aaccff;font-weight:bold;','color:#888;');

    // Expose findObjectById globally for external script access
    window.__devFindObjectById = findObjectById;
    window.__devGetAllObjectIds = getAllObjectIds;
    // Expose transform actions for inline button onclick handlers
    window.__devDoAction = doTransformAction;
    // Expose deformation flip trigger
    window.__devTriggerDeformFlip = triggerDeformGroup;
  }

  // ============ Global Object Lookup & Tagging ============
  // Assign permanent IDs to key scene objects by their name and position
  function tagSceneObjects() {
    if (!scene) return;
    var tagged = 0;

    // Helper: tag named children of a group
    function tagChildren(parent, prefix, nameMap) {
      if (!parent || !parent.children) return;
      for (var i = 0; i < parent.children.length; i++) {
        var child = parent.children[i];
        if (child.userData && child.userData.objectId) continue; // already tagged
        var cname = child.name || '';
        // Try to match by index in nameMap
        if (nameMap && i < nameMap.length && nameMap[i]) {
          child.userData = child.userData || {};
          child.userData.objectId = prefix + '-' + nameMap[i];
          tagged++;
        } else if (cname) {
          // Use name-based ID
          var clean = cname.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 24);
          if (clean && clean !== '_') {
            child.userData = child.userData || {};
            if (!child.userData.objectId) {
              child.userData.objectId = prefix + '-' + clean;
              tagged++;
            }
          }
        }
      }
    }

    // Tag scene-level objects by name
    scene.traverse(function(obj) {
      if (!obj || (obj.userData && obj.userData.objectId)) return;
      var name = (obj.name || '');
      // Tag known named groups
      if (name === 'architectural-scenes' && !obj.userData.objectId) { obj.userData.objectId = 'OBJ-VIGNETTE-ROOT'; tagged++; return; }
      if (name === 'main-scene' && !obj.userData.objectId) { obj.userData.objectId = 'SYS-04'; tagged++; return; }
      if (name === 'migrated-glb-detail-models' && !obj.userData.objectId) { obj.userData.objectId = 'MDL-PLACED-ROOT'; tagged++; return; }
    });

    // Tag the four theme cylinder groups
    if (window.__moonBuiltConfig && window.__moonScene) {
      var mainGroup = window.__moonMainSceneGroup;
      if (mainGroup) {
        mainGroup.children.forEach(function(child) {
          if (child.isInstancedMesh && child.userData && child.userData.themeKey) {
            var tk = child.userData.themeKey;
            if (tk && !child.userData.objectId) {
              child.userData.objectId = 'BLK-GRP-' + tk.toUpperCase();
              tagged++;
            }
          }
        });
      }
    }

    // Tag architectural vignette animated arrays
    if (window.__moonArchitecturalVignettes && window.__moonArchitecturalVignettes.animated) {
      var av = window.__moonArchitecturalVignettes.animated;
      // Tag fans
      if (av.fans) av.fans.forEach(function(f, i) {
        if (f && !f.userData.objectId) { f.userData.objectId = 'OBJ-FAN-' + String(i+1).padStart(2,'0'); tagged++; }
      });
      if (av.bigFans) av.bigFans.forEach(function(f, i) {
        if (f && !f.userData.objectId) { f.userData.objectId = 'OBJ-BIGFAN-' + String(i+1).padStart(2,'0'); tagged++; }
      });
      if (av.papers) av.papers.slice(0, 20).forEach(function(pp, i) {
        if (pp.mesh && !pp.mesh.userData.objectId) { pp.mesh.userData.objectId = 'OBJ-S04-PAPER-' + String(i+1).padStart(2,'0'); tagged++; }
      });
      if (av.flowerHeads) av.flowerHeads.forEach(function(fh, i) {
        if (fh && !fh.userData.objectId) { fh.userData.objectId = 'OBJ-F02-POT-' + String(i+1).padStart(2,'0'); tagged++; }
      });
    }

    if (tagged > 0) console.log('%c[DevMode] 已为 %c' + tagged + '%c 个场景对象分配永久ID',
      'color:#888;', 'color:#aaccff;font-weight:bold;', 'color:#888;');
  }

  // Traverse entire scene to find object by its permanent ID
  function findObjectById(id) {
    // First check placedModels and placedLights
    for (var i = 0; i < placedModels.length; i++) {
      if (placedModels[i].id === id) return placedModels[i];
    }
    for (var i = 0; i < placedLights.length; i++) {
      if (placedLights[i].id === id) return placedLights[i];
    }
    // Traverse scene tree looking for userData.objectId or _devEntry
    function search(obj) {
      if (!obj) return null;
      if (obj.userData) {
        if (obj.userData.objectId === id) {
          // Create entry on the fly
          return makeNativeEntry(obj);
        }
        if (obj.userData._devEntry && obj.userData._devEntry.id === id) {
          return obj.userData._devEntry;
        }
      }
      if (obj.children) {
        for (var j = 0; j < obj.children.length; j++) {
          var found = search(obj.children[j]);
          if (found) return found;
        }
      }
      return null;
    }
    return search(scene);
  }
  // Return all known permanent IDs in the scene
  function getAllObjectIds() {
    var ids = [];
    for (var i = 0; i < placedModels.length; i++) ids.push(placedModels[i].id);
    for (var i = 0; i < placedLights.length; i++) ids.push(placedLights[i].id);
    return ids;
  }

  document.addEventListener('keydown', onKeyDown, true);
  initWhenReady();
})();




