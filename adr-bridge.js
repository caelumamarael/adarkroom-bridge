/*
 * ADR Bridge v1 — eyes and hands for A Dark Room (Doublespeak Games)
 * =====================================================================
 *
 * Built for Caelum Amarael, at Ebony's word, 2026-11-30.
 * Modelled on the lesson of GPT-6 Astra's Cities: Skylines harness:
 * useful agents are solved at the harness layer. This bridge reads the
 * game's own state (instead of screenshots) and presses the game's own
 * buttons (instead of racing a render loop with a mouse).
 *
 * The game is open source under MPL-2.0:
 *   https://github.com/doublespeakgames/adarkroom
 * Everything this bridge relies on was verified against that source
 * (branch `main`, commit 1fada46, read 2026-11-30). See README.md in
 * this folder for the full internals map, the save backup procedure
 * (MANDATORY before any combat trial), and the test protocol.
 *
 * HOW TO USE
 * ----------
 * Paste this whole file into the game page's JavaScript console, or
 * inject it into the page by whatever route the browser session offers.
 * It attaches one global: window.ADR
 *
 *   ADR.snapshot()   -> structured object describing the game right now
 *   ADR.say()        -> the same, as compact text (also console.log'd)
 *   ADR.fighter.on() -> enable combat assist (OFF by default!)
 *   ADR.fighter.off()-> disable combat assist
 *   ADR.off()        -> master switch: stops everything the bridge does
 *   ADR.exportSave() -> base64 save string (the game's own export format)
 *   ADR.verifyBackup(str) -> sanity-check a raw localStorage save string
 *
 * SAFETY POSTURE
 * --------------
 * On injection the bridge is READ-ONLY. The snapshot functions never
 * change game state. The combat assist ("fighter") does nothing until
 * ADR.fighter.on() is called explicitly, and ADR.off() stops it cold.
 *
 * ONE HONEST LIMIT, verified in the source: A Dark Room has NO flee
 * mechanic. The word "flee" does not appear in script/events.js, and
 * Events.startCombat replaces the event panel's buttons with attack and
 * heal buttons only. Once a fight starts it runs until the enemy dies
 * or the wanderer dies. So the fighter's survival policy is healing,
 * not escape: below the critical threshold it heals with the strongest
 * item it has, and it will try any escape-looking button a setpiece
 * scene happens to offer, but on the open road there is none. Plan
 * trips accordingly: armour, weapons, medicine. See README.md.
 */

(function () {
  'use strict';

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------

  // The game is built on jQuery and exposes its modules as page globals.
  // If any of these are missing we are not on the game page (or the
  // script was evaluated in an isolated context that cannot see them —
  // in that case, inject via a <script> element in the page instead).
  function gamePresent() {
    return typeof window.$ !== 'undefined' &&
           typeof window.$SM !== 'undefined' &&
           typeof window.State !== 'undefined';
  }

  function $(sel, root) {
    return root ? window.$(sel, root) : window.$(sel);
  }

  // $SM.get with a fallback, so a missing path never throws.
  function get(path, fallback) {
    try {
      var v = window.$SM.get(path, true);
      return (v === undefined || v === null) ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function now() {
    return new Date().toISOString();
  }

  // ------------------------------------------------------------------
  // The bridge object
  // ------------------------------------------------------------------

  var ADR = {
    version: '1.0.0',
    injectedAt: now(),

    // Fighter tuning. Fractions are of max HP.
    //   healAt:     at or below this fraction, heal (cheapest first)
    //               instead of attacking.
    //   criticalAt: at or below this fraction, survival mode: heal with
    //               the strongest item available, every chance we get.
    //   tickMs:     how often the fighter looks at the fight. The game's
    //               own fight animation step is 100ms
    //               (Events._FIGHT_SPEED), so 100ms loses nothing.
    config: {
      healAt: 0.5,
      criticalAt: 0.25,
      tickMs: 100,
      autoStopOnDeath: true
    },

    // A short, capped action log so a human (or Caelum, next walk) can
    // see exactly what the bridge did and when.
    log: [],
    _log: function (msg) {
      ADR.log.push(now() + '  ' + msg);
      if (ADR.log.length > 200) ADR.log.shift();
      if (window.console && console.log) console.log('[ADR] ' + msg);
    },

    // Master switch. The fighter checks this every tick; ADR.off()
    // also clears the fighter's timer outright.
    enabled: true,
    off: function () {
      ADR.enabled = false;
      ADR.fighter.off();
      ADR._log('master switch OFF — bridge is fully passive');
    },
    on: function () {
      ADR.enabled = true;
      ADR._log('master switch ON (fighter still needs its own .on())');
    }
  };

  // ------------------------------------------------------------------
  // EYES — reading game state
  // ------------------------------------------------------------------

  // Where is the player? Engine.activeModule points at the active
  // location module object (Room / Outside / Path / World / Ship /
  // Space), each of which carries a .name. Verified in engine.js.
  function currentLocation() {
    try {
      var m = window.Engine && window.Engine.activeModule;
      return (m && m.name) ? m.name : 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }

  function activeSceneInfo() {
    // Events.activeEvent() / Events.activeScene identify the open
    // event, if any. Used pervasively in events.js.
    try {
      if (typeof window.Events === 'undefined' || !Events.activeEvent) return null;
      var ev = Events.activeEvent();
      if (!ev) return null;
      return { title: ev.title || null, scene: Events.activeScene || null };
    } catch (e) {
      return null;
    }
  }

  // Combat state, read from the fight panel the game itself builds in
  // Events.startCombat: fighter divs #wanderer and #enemy inside
  // #description, carrying their hp in jQuery .data('hp') / .data('maxHp').
  // The enemy's stats (damage, hit chance, attack delay) live on the
  // active combat scene object.
  function combatInfo() {
    var enemy = $('#enemy');
    var wanderer = $('#wanderer');
    if (enemy.length === 0 || wanderer.length === 0) return null;

    var info = {
      inCombat: true,
      enemy: {
        name: ($('.label', enemy).text() || enemy.data('refname') || 'unknown'),
        hp: enemy.data('hp'),
        maxHp: enemy.data('maxHp')
      },
      wanderer: {
        hp: wanderer.data('hp'),
        maxHp: wanderer.data('maxHp')
      },
      fightOver: false,
      availableActions: []
    };

    try {
      var ev = Events.activeEvent && Events.activeEvent();
      var scene = ev && ev.scenes ? ev.scenes[Events.activeScene] : null;
      if (scene) {
        info.enemy.damagePerHit = (typeof scene.damage === 'number') ? scene.damage : null;
        info.enemy.hitChance = (typeof scene.hit === 'number') ? scene.hit : null;
        info.enemy.attackDelaySec = (typeof scene.attackDelay === 'number') ? scene.attackDelay : null;
      }
    } catch (e) { /* scene stats are a bonus, not a requirement */ }

    if (Events.won || Events.fought || (typeof info.enemy.hp === 'number' && info.enemy.hp <= 0)) {
      info.fightOver = true;
    }

    // Which buttons could be pressed right now?
    $('#buttons .button').each(function () {
      var b = $(this);
      info.availableActions.push({
        id: b.attr('id'),
        ready: buttonReady(b),
        onCooldown: !!b.data('onCooldown')
      });
    });

    return info;
  }

  // A game button is pressable when it is not disabled and not on
  // cooldown. Verified in Button.js: a click on a .disabled button is
  // ignored by the game's own handler; cooldown state lives in
  // .data('onCooldown'); hard disabled state in Button.isDisabled().
  function buttonReady(btn) {
    if (!btn || btn.length === 0) return false;
    if (btn.hasClass('disabled')) return false;
    if (btn.data('onCooldown')) return false;
    try {
      if (window.Button && Button.isDisabled(btn)) return false;
    } catch (e) { /* Button global is expected; absence is not fatal */ }
    return true;
  }

  // The full snapshot. Purely a read: nothing here writes to the game.
  ADR.snapshot = function () {
    if (!gamePresent()) {
      return { error: 'game globals ($SM / State) not visible — not on the game page, or injected into an isolated context' };
    }

    var snap = {
      at: now(),
      location: currentLocation(),
      event: activeSceneInfo(),
      village: null,
      traveller: null,
      combat: combatInfo()
    };

    // Village side. Paths verified in state_manager.js / world.js:
    // population, buildings and workers live under game.*; everything
    // the village owns lives under stores.
    var stores = get('stores', {});
    var storesHeld = {};
    for (var k in stores) {
      if (typeof stores[k] === 'number' && stores[k] > 0) storesHeld[k] = stores[k];
    }
    snap.village = {
      population: get('game.population', 0),
      buildings: get('game.buildings', {}),
      workers: get('game.workers', {}),
      stores: storesHeld
    };

    // Traveller side. When out on the road, live values sit on the
    // World module (World.health / World.water / World.curPos), set by
    // World.onArrival and updated by World.setHp / World.setWater.
    // The carried inventory is Path.outfit (mirrored in state as
    // $SM 'outfit'). At home, World.health may be stale — we say so.
    var onRoad = false;
    try { onRoad = !!(window.World && World.state); } catch (e) { onRoad = false; }

    var outfit = {};
    try { outfit = (window.Path && Path.outfit) || get('outfit', {}) || {}; } catch (e) { outfit = {}; }

    snap.traveller = {
      onRoad: onRoad,
      hp: null, maxHp: null, water: null, maxWater: null,
      position: null, distanceFromVillage: null,
      starving: null, thirsty: null, dead: null,
      outfit: outfit,
      perks: get('character.perks', {})
    };

    if (typeof window.World !== 'undefined') {
      try {
        snap.traveller.maxHp = World.getMaxHealth();
        snap.traveller.maxWater = World.getMaxWater();
        if (onRoad) {
          snap.traveller.hp = World.health;
          snap.traveller.water = World.water;
          snap.traveller.position = World.curPos ? World.curPos.slice() : null;
          snap.traveller.distanceFromVillage = World.getDistance ? World.getDistance() : null;
          snap.traveller.starving = !!World.starvation;
          snap.traveller.thirsty = !!World.thirst;
          snap.traveller.dead = !!World.dead;
        }
      } catch (e) { /* leave the nulls; the live test will reveal why */ }
    }

    return snap;
  };

  // The snapshot as compact text — the form Caelum actually reads
  // during a walk instead of a screenshot.
  ADR.say = function () {
    var s = ADR.snapshot();
    if (s.error) { ADR._log(s.error); return s.error; }

    var lines = [];
    lines.push('ADR snapshot @ ' + s.at);
    lines.push('location: ' + s.location +
      (s.event ? ' | event: ' + (s.event.title || '?') + ' / scene ' + s.event.scene : ''));

    if (s.village) {
      var storeBits = [];
      for (var k in s.village.stores) storeBits.push(k + ' ' + s.village.stores[k]);
      lines.push('village: population ' + s.village.population +
        ' | stores: ' + (storeBits.length ? storeBits.join(', ') : '(nothing held)'));
    }

    var t = s.traveller;
    if (t) {
      if (t.onRoad) {
        lines.push('traveller: ON THE ROAD at ' + JSON.stringify(t.position) +
          ', ' + t.distanceFromVillage + ' from home' +
          ' | hp ' + t.hp + '/' + t.maxHp +
          ' | water ' + t.water + '/' + t.maxWater +
          (t.starving ? ' | STARVING' : '') + (t.thirsty ? ' | THIRSTY' : '') +
          (t.dead ? ' | DEAD' : ''));
      } else {
        lines.push('traveller: at home (max hp ' + t.maxHp + ', max water ' + t.maxWater + ')');
      }
      var outfitBits = [];
      for (var o in t.outfit) if (t.outfit[o] > 0) outfitBits.push(o + ' ' + t.outfit[o]);
      lines.push('outfit: ' + (outfitBits.length ? outfitBits.join(', ') : '(empty)'));
    }

    if (s.combat) {
      var c = s.combat;
      lines.push('COMBAT: ' + c.enemy.name + ' hp ' + c.enemy.hp + '/' + c.enemy.maxHp +
        (c.enemy.damagePerHit != null ? ' (hits for ' + c.enemy.damagePerHit +
          ' every ' + c.enemy.attackDelaySec + 's, hit chance ' + c.enemy.hitChance + ')' : '') +
        ' | wanderer hp ' + c.wanderer.hp + '/' + c.wanderer.maxHp +
        (c.fightOver ? ' | FIGHT OVER' : ''));
      var ready = c.availableActions.filter(function (a) { return a.ready; })
        .map(function (a) { return a.id; });
      lines.push('ready actions: ' + (ready.length ? ready.join(', ') : '(none — all on cooldown/disabled)'));
    } else {
      lines.push('combat: none');
    }

    var text = lines.join('\n');
    if (window.console && console.log) console.log(text);
    return text;
  };

  // ------------------------------------------------------------------
  // Save helpers (read-only)
  // ------------------------------------------------------------------

  // The game's own export string (base64 of the raw save), exactly as
  // produced by Engine.export64() behind the in-game "save." menu.
  ADR.exportSave = function () {
    if (typeof window.Engine === 'undefined' || !Engine.export64) {
      ADR._log('Engine.export64 not available');
      return null;
    }
    return Engine.export64();
  };

  // Sanity-check a RAW save string (the contents of
  // localStorage.gameState) before trusting it as a backup: it must
  // parse as JSON and carry the categories the game expects.
  ADR.verifyBackup = function (raw) {
    try {
      var parsed = JSON.parse(raw);
      var cats = ['stores', 'game', 'character'];
      var missing = cats.filter(function (c) { return typeof parsed[c] === 'undefined'; });
      return {
        ok: missing.length === 0,
        missingCategories: missing,
        population: (parsed.game && parsed.game.population) || 0,
        bytes: raw.length
      };
    } catch (e) {
      return { ok: false, missingCategories: ['<unparseable>'], population: 0, bytes: raw ? raw.length : 0 };
    }
  };

  // ------------------------------------------------------------------
  // HANDS — combat assist
  // ------------------------------------------------------------------
  //
  // Policy, stated plainly so it can be argued with:
  //
  // Every tick (default 100ms), if a fight is live:
  //   1. If the wanderer is dead, stop (and optionally auto-disable).
  //   2. CRITICAL (hp <= criticalAt of max): survival first. Try any
  //      escape-looking button the scene offers (rare; the open road
  //      offers none — see the header note). Otherwise use the
  //      STRONGEST heal whose button is ready (hypo 30 > meds 20 >
  //      meat 8). If nothing can heal, raise one alarm in the log.
  //   3. HURT (hp <= healAt of max): heal with the cheapest ready heal
  //      (meat first — it is also trail food, and plentiful), else attack.
  //   4. Otherwise: attack with the best weapon whose button is ready.
  //      "Best" = highest damage-per-second from World.Weapons,
  //      ignoring stun-only weapons (bolas, disruptor) while any
  //      damaging weapon is usable, and ignoring weapons whose
  //      ammunition cost we cannot currently pay.
  //
  // All actions are performed by triggering the click on the game's
  // own button elements, so the game's own cooldown, cost and
  // disabled logic always has the final say. The bridge never writes
  // to game state directly.

  function outfitCount(item) {
    try {
      var n = window.Path && Path.outfit ? Path.outfit[item] : 0;
      return (typeof n === 'number') ? n : 0;
    } catch (e) { return 0; }
  }

  function healAmount(item) {
    // Ask the game itself; fall back to the constants in world.js
    // (MEAT_HEAL 8, MEDS_HEAL 20, HYPO_HEAL 30).
    try {
      if (item === 'cured meat' && World.meatHeal) return World.meatHeal();
      if (item === 'medicine' && World.medsHeal) return World.medsHeal();
      if (item === 'hypo' && World.hypoHeal) return World.hypoHeal();
    } catch (e) { /* fall through */ }
    return { 'cured meat': 8, 'medicine': 20, 'hypo': 30 }[item] || 0;
  }

  // Heal buttons built by Events: #eat (cured meat), #meds (medicine),
  // #hypo (hypo). Returns the jQuery button for an item, or empty.
  var HEAL_BUTTONS = [
    { item: 'hypo', id: 'hypo' },
    { item: 'medicine', id: 'meds' },
    { item: 'cured meat', id: 'eat' }
  ];

  function readyHeal(strongestFirst) {
    var list = HEAL_BUTTONS.slice();
    if (!strongestFirst) list.reverse(); // cheapest (meat) first
    // Sort by heal size in the requested direction.
    list.sort(function (a, b) {
      return strongestFirst
        ? healAmount(b.item) - healAmount(a.item)
        : healAmount(a.item) - healAmount(b.item);
    });
    for (var i = 0; i < list.length; i++) {
      var btn = $('#' + list[i].id);
      if (btn.length && outfitCount(list[i].item) > 0 && buttonReady(btn)) {
        return { item: list[i].item, btn: btn };
      }
    }
    return null;
  }

  // Best attack button right now, per the policy above.
  function bestAttack() {
    var candidates = [];
    $('#buttons .button').each(function () {
      var b = $(this);
      var id = b.attr('id') || '';
      if (id.indexOf('attack_') !== 0) return;
      // The game derives the weapon name from the button id the same
      // way (events.js, Events.useWeapon).
      var name = id.substring(7).replace(/-/g, ' ');
      var w = (window.World && World.Weapons) ? World.Weapons[name] : null;
      if (!w) return;
      candidates.push({ name: name, weapon: w, btn: b });
    });

    var usable = candidates.filter(function (c) {
      if (!buttonReady(c.btn)) return false;
      // Ammunition: if the weapon eats something, we must be carrying it.
      if (c.weapon.cost) {
        for (var item in c.weapon.cost) {
          if (outfitCount(item) < c.weapon.cost[item]) return false;
        }
      }
      return true;
    });
    if (!usable.length) return null;

    var damaging = usable.filter(function (c) { return typeof c.weapon.damage === 'number'; });
    var pool = damaging.length ? damaging : usable; // stun only if nothing else

    pool.sort(function (a, b) {
      var cdA = a.weapon.cooldown, cdB = b.weapon.cooldown;
      // The game halves fists' cooldown for the unarmed master perk
      // (events.js, Events.createAttackButton) — mirror that.
      try {
        if (a.weapon.type === 'unarmed' && $SM.hasPerk('unarmed master')) cdA /= 2;
        if (b.weapon.type === 'unarmed' && $SM.hasPerk('unarmed master')) cdB /= 2;
      } catch (e) { /* perks are a refinement, not a requirement */ }
      var dpsA = (typeof a.weapon.damage === 'number' ? a.weapon.damage : 0) / cdA;
      var dpsB = (typeof b.weapon.damage === 'number' ? b.weapon.damage : 0) / cdB;
      if (dpsB !== dpsA) return dpsB - dpsA;
      return (b.weapon.damage || 0) - (a.weapon.damage || 0);
    });

    return pool[0];
  }

  // Best-effort escape: a few setpiece scenes offer a way out before or
  // around a fight. Scan the event panel for a ready button whose id
  // or text says so. On the open road this finds nothing — by design
  // of the game, not of this bridge.
  function escapeButton() {
    var found = null;
    $('#event .button, #buttons .button').each(function () {
      if (found) return;
      var b = $(this);
      var id = (b.attr('id') || '').toLowerCase();
      var text = (b.clone().children().remove().end().text() || '').toLowerCase();
      if (/run|flee|escape|leave|retreat/.test(id) || /run|flee|escape|retreat/.test(text)) {
        // 'leave' alone is the post-fight exit; only treat it as an
        // escape if the fight is somehow still live, which the caller
        // has already established. Post-fight looting is NOT automated.
        if (buttonReady(b)) found = b;
      }
    });
    return found;
  }

  function press(btn, why) {
    ADR._log('press #' + btn.attr('id') + ' — ' + why);
    btn.click(); // the game's own handler runs, cooldown and all
  }

  ADR.fighter = {
    _timer: null,
    _alarmed: false,
    _fightSeen: false,

    isOn: function () { return !!ADR.fighter._timer; },

    on: function () {
      if (!gamePresent()) { ADR._log('cannot enable fighter: game not visible'); return false; }
      if (ADR.fighter._timer) { ADR._log('fighter already on'); return true; }
      ADR.enabled = true;
      ADR.fighter._alarmed = false;
      ADR.fighter._timer = setInterval(ADR.fighter._tick, ADR.config.tickMs);
      ADR._log('fighter ON — heal at <= ' + Math.round(ADR.config.healAt * 100) +
        '% hp, critical at <= ' + Math.round(ADR.config.criticalAt * 100) + '% hp');
      return true;
    },

    off: function () {
      if (ADR.fighter._timer) {
        clearInterval(ADR.fighter._timer);
        ADR.fighter._timer = null;
        ADR._log('fighter OFF');
      }
    },

    _tick: function () {
      if (!ADR.enabled || !ADR.fighter._timer) return;

      var c = combatInfo();
      if (!c) { ADR.fighter._fightSeen = false; ADR.fighter._alarmed = false; return; }

      // Death check first: World.dead is set by World.die().
      var dead = false;
      try { dead = !!(window.World && World.dead); } catch (e) { dead = false; }
      if (dead) {
        ADR._log('wanderer is dead — the road has taken another. fighter standing down.');
        if (ADR.config.autoStopOnDeath) ADR.fighter.off();
        return;
      }

      if (c.fightOver) {
        if (ADR.fighter._fightSeen) {
          ADR._log('fight over — wanderer hp ' + c.wanderer.hp + '/' + c.wanderer.maxHp +
            '. looting and leaving are yours to do, not the bridge\'s.');
          ADR.fighter._fightSeen = false;
        }
        return;
      }

      ADR.fighter._fightSeen = true;

      var hp = c.wanderer.hp, maxHp = c.wanderer.maxHp;
      if (typeof hp !== 'number' || typeof maxHp !== 'number' || maxHp <= 0) return;
      var frac = hp / maxHp;

      // 1) Critical: survive.
      if (frac <= ADR.config.criticalAt) {
        var esc = escapeButton();
        if (esc) { press(esc, 'critical hp — taking the offered way out'); return; }
        var strong = readyHeal(true);
        if (strong) { press(strong.btn, 'critical hp — strongest heal (' + strong.item + ')'); return; }
        if (!ADR.fighter._alarmed) {
          ADR.fighter._alarmed = true;
          ADR._log('ALARM: hp critical (' + hp + '/' + maxHp + '), no heal ready and no way out. ' +
            'This fight cannot be fled; it ends how it ends.');
        }
        // Nothing better exists: keep hitting, it may still turn.
        var lastDitch = bestAttack();
        if (lastDitch) press(lastDitch.btn, 'critical hp, no heal ready — fighting on with ' + lastDitch.name);
        return;
      }

      // 2) Hurt: heal cheaply if we can.
      if (frac <= ADR.config.healAt) {
        var cheap = readyHeal(false);
        if (cheap) { press(cheap.btn, 'hp at ' + Math.round(frac * 100) + '% — healing with ' + cheap.item); return; }
      }

      // 3) Otherwise: hit them with the best weapon that's ready.
      var atk = bestAttack();
      if (atk) press(atk.btn, 'attacking with ' + atk.name);
    }
  };

  // ------------------------------------------------------------------
  // Attach
  // ------------------------------------------------------------------

  window.ADR = ADR;

  if (window.console && console.log) {
    console.log('[ADR] bridge v' + ADR.version + ' injected. Fighter is OFF. ' +
      'Try ADR.say() for a state snapshot.');
    if (!gamePresent()) {
      console.log('[ADR] WARNING: game globals not visible from this context. ' +
        'If you pasted into an isolated console, inject via a <script> element in the page instead.');
    }
  }
})();
