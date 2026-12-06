/* ============================================================
   Stratège / Duel d'animes — moteur de règles (sans interface)
   - Pur : aucune dépendance au DOM, tourne dans Node ET dans le navigateur
   - Déterministe : état = f(seed, first, actions) → rejouable (audit, litiges)
   - Symétrique : joueurs 0 et 1 traités pareil (plus de « joueur = IA »)
   - Informations cachées : view(G, p) ne renvoie que ce que p a le droit de voir
   API : createGame, legalActions, apply, view, timeout, matchTimeout, replay
   ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DuelEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAXC = 12, START_EN = 12;
  var NAMES = {}; // facultatif : le client peut fournir les noms (id → nom)

  // ---- Données de cartes (valeurs finales du jeu, après toutes les surcharges) ----
  var HAS_PW = {}; [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,21,22,23,24,25].forEach(function (i) { HAS_PW[i] = 1; });
  var COST = {1:3,2:2,3:4,4:2,5:2,6:4,7:2,8:2,9:3,10:2,11:3,12:1,13:3,14:1,15:3,16:2,17:1,18:3,21:6,22:2,23:0,24:0,25:2,29:2};
  var RK   = {1:1,2:3,3:3,4:3,5:3,6:3,7:1,8:2,9:2,10:2,11:2,12:3,13:2,14:1,15:2,16:2,17:2,18:1,21:2,22:2,23:3,24:3,25:2,29:2};
  var PHYS = {2:1,5:1,6:1,7:1,13:1,14:1,18:1,21:1,22:1}; // attaques « physiques » : bouclier/contre
  var PWNAME = {1:'Bouclier',2:'Destruction',3:'Contre',4:'Brouille le temps',5:'Abandon ou perte',6:'Anti-magie',7:'Gel',8:'Illusion (1 carte)',9:'Illusion (mélange)',10:'Dissipe les illusions',11:'Dissipe Ribana et renvoie',12:'Copie les illusions',13:'Observe la main',14:'Montre ou pioche',15:'Restaure les pouvoirs',16:'Protège un pouvoir',17:'Pioche 1 parmi 3',18:'Carte inutile',21:'Duplique',22:'Copie le meilleur pouvoir',23:'Recharge +4',24:'Drain -2',25:'Impose la couleur',29:'Illusion copiée'};

  // ---- Aléatoire seedé (mulberry32), état dans G.rng ----
  function rand(G) { G.rng = (G.rng + 0x6D2B79F5) | 0; var t = G.rng; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  function rnd(G, n) { return Math.floor(rand(G) * n); }
  function shuf(G, a) { a = a.slice(); for (var i = a.length - 1; i > 0; i--) { var j = rnd(G, i + 1), t = a[i]; a[i] = a[j]; a[j] = t; } return a; }

  function mkCard(G, id, c) { return { id: id, pw: HAS_PW[id] ? id : 0, c: c, s: rnd(G, 4) }; }
  function rc(G, c) { return mkCard(G, 1 + rnd(G, 26), c == null ? rnd(G, 2) : c); }
  function pub(c) { return c && { id: c.id, c: c.c, s: c.s }; }
  function priv(c) { return { id: c.id, pw: c.pw, c: c.c, s: c.s, fz: c.fz || 0, prot: c.prot || 0 }; }
  function H(G, w) { return G.h[w]; }

  // Pioche en banque : équilibre les couleurs (port exact de bc())
  function bc(G, w) {
    var b = 0, r = 0, L = G.lastc[w];
    G.h[w].forEach(function (x) { x.c ? r++ : b++; });
    var f = b - r >= 2 ? 1 : r - b >= 3 ? 0 : -1;
    var c = f >= 0 ? f : (rand(G) < Math.min(.9, Math.max(.2, .62 + (b - r) * .15)) ? 1 : 0);
    if (f < 0 && L.length > 1 && L[0] === L[1] && c === L[0]) c ^= 1;
    var tw = G.h[w].filter(function (x) { return x.c !== c; });
    if (tw.length && rand(G) < .2) {
      var x = tw[rnd(G, tw.length)]; L.unshift(c); L.length = Math.min(L.length, 2);
      var k = mkCard(G, x.id, c); k.s = x.s; return k;
    }
    L.unshift(c); L.length = Math.min(L.length, 2); return rc(G, c);
  }

  function canPlay(G, c) { return c.fz > 0 ? false : (c.id === 26 || c.c === G.top.c || c.s === G.top.s); }

  // ---- Événements (journal) ----
  // me = texte pour le joueur `who`, opp = texte pour l'autre ; vis = 'all' ou index d'un joueur
  function E(G, who, me, opp, extra) {
    var e = { n: G.events.length, k: 'log', who: who, me: me, opp: opp == null ? me : opp, vis: 'all' };
    if (extra) for (var k in extra) e[k] = extra[k];
    G.events.push(e); return e;
  }
  function secret(G, to, obj) { obj.n = G.events.length; obj.vis = to; G.events.push(obj); }
  function text(e, p) { return e.who === p ? e.me : e.opp; }

  function mkSt() { return { sh: 0, ref: 0, blk: 0, one: 0, ill: 0, li: null, ilv: 0, ilr: 0, cp: [], pl: {} }; }

  // finish(G, gagnant, texteDuGagnant, texteDuPerdant) — gagnant null = nul (même texte pour les deux)
  function finish(G, winner, winTxt, loseTxt) {
    if (G.over) return;
    G.over = true; G.winner = winner; G.reason = winTxt;
    G.gen = null; G.pending = null;
    E(G, winner == null ? 0 : winner, winTxt, loseTxt, { k: 'over', winner: winner });
  }
  function limits(G, actor) {
    if (G.over) return;
    var o = actor ^ 1;
    if (G.h[o].length >= MAXC) finish(G, actor, 'L’adversaire a atteint 12 cartes : tu gagnes !', 'Tu as atteint 12 cartes : tu perds !');
    else if (G.h[actor].length >= MAXC) finish(G, o, 'L’adversaire a atteint 12 cartes : tu gagnes !', 'Tu as atteint 12 cartes : tu perds !');
  }
  function best(G, v) { var b = -1; G.h[v].forEach(function (c, i) { if (c.pw && (b < 0 || RK[c.pw] > RK[G.h[v][b].pw])) b = i; }); return b; }
  function strip(G, v, i) {
    var c = G.h[v][i]; if (!c) return;
    if (c.prot > 0) { E(G, v ^ 1, 'La carte de l’adversaire est protégée', 'Ta carte est protégée'); return; }
    if (c.pw) E(G, v ^ 1, 'Tu as détruit le pouvoir d’une carte adverse', 'L’adversaire a détruit le pouvoir de ta carte', { card: c.id });
    else E(G, v ^ 1, 'Tu as visé une carte adverse : plus de pouvoir', 'L’adversaire a visé ta carte : plus de pouvoir');
    c.pw = 0;
  }

  // Attaque : gère bouclier (physique) et contre (physique, sauf 18). fn est un générateur (a,v).
  function* atk(G, w, ctx, fn) {
    var ph = !!PHYS[ctx.p], v = w ^ 1, a = w, b = v, s = G.st[v];
    if (ph && s.sh > 0) { s.sh--; E(G, v, 'Ton bouclier a bloqué son attaque', 'Le bouclier de l’adversaire a bloqué ton attaque'); return; }
    if (ph && s.ref > 0 && ctx.p !== 18) {
      s.ref--; E(G, v, 'Tu as renvoyé son attaque contre lui !', 'L’adversaire a renvoyé ton attaque contre toi !');
      a = v; b = w;
      if (G.st[w].sh > 0) { G.st[w].sh--; E(G, w, 'Ton bouclier a bloqué le renvoi', 'Le bouclier de l’adversaire a bloqué le renvoi'); return; }
    }
    if (!G.h[a].length || !G.h[b].length) return;
    yield* fn(a, b);
  }

  // ---- Pouvoirs : générateurs. `yield {who,kind,options...}` = décision, reprend avec l'index choisi ----
  var P = {};
  P[1] = function* (G, w) { G.st[w].sh = 1; E(G, w, 'Tu as activé un bouclier', 'L’adversaire a activé un bouclier'); };
  P[2] = function* (G, w, ctx) { yield* atk(G, w, ctx, function* (a, v) { var b = best(G, v); if (b < 0) { E(G, a, 'Aucun pouvoir à détruire'); return; } strip(G, v, b); }); };
  P[3] = function* (G, w) { G.st[w].ref = 1; E(G, w, 'Tu as préparé un contre', 'L’adversaire prépare un contre'); };
  P[4] = function* (G, w) {
    var k = yield { who: w, kind: 'choice', prompt: 'Novarion : que fais-tu du temps de l’adversaire ?', options: ['Le stopper', 'L’accélérer', 'Le ralentir'], n: 3, def: 2 };
    G.warp[w ^ 1] = { k: k, at: G.moves };
    var nm = ['stoppé', 'accéléré', 'ralenti'][k];
    E(G, w, 'Tu as ' + nm + ' le temps de l’adversaire pour toute la partie', 'L’adversaire a ' + nm + ' ton temps pour toute la partie', { warp: { target: w ^ 1, k: k } });
  };
  P[5] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var k = yield { who: v, kind: 'choice', prompt: 'L’adversaire exige : abandonner ou perdre ton meilleur pouvoir ?', options: ['Abandonner', 'Perdre le pouvoir'], n: 2, def: 1 };
      if (k === 0) return finish(G, a, 'L’adversaire a abandonné : tu gagnes !', 'Tu as abandonné : tu perds');
      var b = best(G, v);
      if (b >= 0) strip(G, v, b);
      else { G.h[v].push(bc(G, v), bc(G, v)); E(G, a, 'Tu as forcé l’adversaire à piocher 2 cartes', 'L’adversaire t’a forcé à piocher 2 cartes'); }
    });
  };
  P[6] = function* (G, w, ctx) { yield* atk(G, w, ctx, function* (a, v) { G.st[v].blk = 2; E(G, a, 'Tu as bloqué ses pouvoirs pour 2 tours', 'L’adversaire a bloqué tes pouvoirs pour 2 tours'); }); };
  P[7] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var n = G.h[v].length, i;
      if (G.st[v].one) i = rnd(G, n); // illusion Velkor : l'attaquant ne voit qu'une carte → cible aveugle
      else i = yield { who: a, kind: 'pickCard', prompt: 'Carte adverse à geler', target: v, n: n, def: 0 };
      G.h[v][i].fz = 2;
      E(G, a, 'Tu as gelé une carte adverse pour 2 tours', 'L’adversaire a gelé une de tes cartes pour 2 tours');
    });
  };
  P[8] = function* (G, w) { var s = G.st[w]; s.one = 1; s.ill = 1; s.li = 'V'; s.ilv = 1; E(G, w, 'Tu as lancé une illusion : il croit que tu as 1 carte', 'L’adversaire a lancé une illusion sur sa main'); };
  P[9] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var o = G.h[v], ix = []; o.forEach(function (c, i) { if (c.pw) ix.push(i); });
      if (ix.length < 2) { E(G, a, 'Pas assez de pouvoirs à intervertir'); return; }
      var ps = ix.map(function (i) { return o[i].pw; });
      ix.forEach(function (i, k) { if (o[i].opw == null) o[i].opw = o[i].pw; o[i].pw = ps[(k + 1) % ps.length]; });
      var s = G.st[w]; s.ill = 1; s.li = 'R'; s.ilr = 1;
      E(G, a, 'Tu as mélangé les pouvoirs adverses', 'L’adversaire a mélangé les pouvoirs de tes cartes');
    });
  };
  P[10] = function* (G, w) {
    var o = G.st[w ^ 1], n = 0;
    if (o.one) { o.one = 0; n++; } o.ilv = 0; o.ilr = 0;
    G.h[w].forEach(function (c) { if (c.opw != null) { if (c.pw) c.pw = c.opw; delete c.opw; n++; } });
    E(G, w, n ? 'Tu as dissipé les illusions' : 'Aucune illusion active', n ? 'L’adversaire a dissipé les illusions' : 'Aucune illusion active');
  };
  P[11] = function* (G, w, ctx) {
    var o = G.h[w], hit = o.some(function (c) { return c.opw != null; });
    if (!hit) { E(G, w, 'Aucune illusion de Ribana à renvoyer'); return; }
    o.forEach(function (c) { if (c.opw != null) { if (c.pw) c.pw = c.opw; delete c.opw; } });
    G.st[w ^ 1].ilr = 0;
    E(G, w, 'Tu as dissipé l’illusion de Ribana et la renvoies', 'L’adversaire a dissipé l’illusion de Ribana et la renvoie');
    yield* P[9](G, w, ctx);
  };
  P[12] = function* (G, w, ctx) {
    var o = G.st[w ^ 1], av = []; if (o.ilv) av.push('V'); if (o.ilr) av.push('R');
    if (!av.length) { E(G, w, 'Aucune illusion à copier : énergie perdue'); return; }
    var me = G.st[w]; av.forEach(function (k) { if (me.cp.indexOf(k) < 0) me.cp.push(k); });
    E(G, w, 'Tu as copié une illusion (sans annuler l’adversaire)', 'L’adversaire a copié une illusion');
    if (ctx.card && me.cp.length) ctx.card.pw = 29;
  };
  P[13] = function* (G, w, ctx) {
    if (G.st[w ^ 1].ill) { E(G, w, 'Illusion active : observation impossible'); return; }
    yield* atk(G, w, ctx, function* (a, v) {
      E(G, a, 'Tu regardes sa main (3 s)', 'L’adversaire regarde ta main');
      secret(G, a, { k: 'reveal', to: a, cards: G.h[v].map(priv), ms: 3000 });
    });
  };
  P[14] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var opts = ['Piocher'].concat(G.h[v].map(function (c) { return 'Montrer ' + (NAMES[c.id] || '#' + c.id); }));
      var k = yield { who: v, kind: 'choice', prompt: 'L’adversaire exige : montre une carte ou pioche', options: opts, n: opts.length, def: 0 };
      if (k === 0) { G.h[v].push(bc(G, v)); E(G, a, 'Tu as forcé l’adversaire à piocher', 'L’adversaire t’a forcé à piocher'); }
      else {
        var c = G.h[v][k - 1];
        E(G, a, 'Tu as vu une carte de l’adversaire', 'L’adversaire a vu ta carte #' + c.id);
        secret(G, a, { k: 'reveal', to: a, cards: [priv(c)], ms: 2000 });
      }
    });
  };
  P[15] = function* (G, w) {
    var n = 0;
    G.h[w].forEach(function (c) { if (!c.pw && HAS_PW[c.id] && c.id !== 15) { c.pw = c.id; n++; } if (c.fz > 0) { c.fz = 0; n++; } });
    if (G.st[w].blk > 0) { G.st[w].blk = 0; n++; }
    if (!n) { E(G, w, 'Rien à restaurer : énergie perdue'); return; }
    E(G, w, 'Tu as restauré tous tes pouvoirs (gel et neutralisation levés)', 'L’adversaire a restauré ses pouvoirs');
  };
  P[16] = function* (G, w) {
    var o = G.h[w], ix = []; o.forEach(function (c, i) { if (c.pw) ix.push(i); });
    if (!ix.length) { E(G, w, 'Aucune carte avec pouvoir à protéger'); return; }
    var k = yield { who: w, kind: 'ownCard', prompt: 'Carte à protéger 2 tours', options: ix.map(function (i) { return priv(o[i]); }), n: ix.length, def: 0, secret: true };
    o[ix[k]].prot = 2;
    E(G, w, 'Tu protèges une carte : pouvoir gratuit et indestructible 2 tours', 'L’adversaire protège une carte');
  };
  P[17] = function* (G, w) {
    var cs = [bc(G, w), bc(G, w), bc(G, w)];
    var k = yield { who: w, kind: 'draw3', prompt: 'Destin stellaire : choisis 1 carte ou aucune', options: cs.map(priv), n: 4, def: 3, secret: true };
    if (k > 2) { E(G, w, 'Tu n’as rien pioché', 'L’adversaire n’a rien pioché'); return; }
    G.h[w].push(cs[k]); E(G, w, 'Tu pioches une carte', 'L’adversaire pioche une carte');
  };
  P[18] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var cs = []; for (var k = 0; k < 12; k++) cs.push(rc(G));
      var sc = function (c) { return (canPlay(G, c) ? 2 : 0) + (c.pw ? 1 : 0); };
      cs.sort(function (x, y) { return sc(x) - sc(y); });
      if (G.h[v].length >= MAXC - 2) { E(G, a, 'Sans effet : trop près de la limite'); return; }
      G.h[v].push(cs[0]); E(G, a, 'Tu as donné une carte inutile à l’adversaire', 'L’adversaire t’a donné une carte inutile');
    });
  };
  P[21] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var o = G.h[v], pr = function (c) { return c.pw && !(c.prot > 0); }, ix = [];
      o.forEach(function (c, i) { if (pr(c)) ix.push(i); });
      var i = ix.length ? ix[rnd(G, ix.length)] : rnd(G, o.length), c = o[i], had = pr(c), n = had ? 2 : 3;
      if (o.length + n >= MAXC - 1) { E(G, a, 'Sans effet : trop près de la limite'); return; }
      if (had) c.pw = 0;
      for (var k = 0; k < n; k++) o.push({ id: c.id, pw: 0, c: c.c, s: c.s });
      E(G, a, 'Tu as dupliqué une carte adverse : +' + n + ' cartes pour lui', 'L’adversaire a dupliqué ta carte #' + c.id + ' : +' + n + ' cartes pour toi');
    });
  };
  P[22] = function* (G, w, ctx) {
    yield* atk(G, w, ctx, function* (a, v) {
      var o = G.h[v], b = -1;
      o.forEach(function (c, i) { if (c.pw && c.pw !== 22 && c.pw !== 12 && (b < 0 || RK[c.pw] > RK[o[b].pw])) b = i; });
      if (b < 0) { E(G, a, 'Aucun pouvoir à copier'); return; }
      var pw = o[b].pw, me = G.h[a];
      var t = ctx.card && me.indexOf(ctx.card) >= 0 ? ctx.card : me.filter(function (c) { return !c.pw; })[0];
      if (!t) { E(G, a, 'Aucune carte pour recevoir la copie'); return; }
      t.pw = pw; E(G, a, 'Tu as copié son meilleur pouvoir', 'L’adversaire a copié ton meilleur pouvoir');
    });
  };
  P[23] = function* (G, w) { G.en[w] += 4; E(G, w, 'Tu as rechargé ton énergie de 4', 'L’adversaire a rechargé son énergie de 4'); };
  P[24] = function* (G, w) { var v = w ^ 1; G.en[v] = Math.max(0, G.en[v] - 2); E(G, w, 'Tu as drainé 2 énergies à l’adversaire', 'L’adversaire t’a drainé 2 énergies'); };
  P[25] = function* (G, w) {
    if (G.lock === w) { E(G, w, 'Couleur verrouillée par l’adversaire : changement impossible'); return; }
    G.lock = w ^ 1;
    var k = yield { who: w, kind: 'choice', prompt: 'Choisis la couleur du jeu', options: ['⚫ Noir', '🔴 Rouge'], n: 2, def: 0 };
    G.top.c = k;
    E(G, w, 'Tu imposes ' + (k ? 'rouge' : 'noir') + ' et verrouilles la couleur pour le prochain tour', 'L’adversaire impose ' + (k ? 'rouge' : 'noir') + ' et verrouille la couleur pour le prochain tour');
  };
  P[29] = function* (G, w, ctx) {
    var me = G.st[w], cp = me.cp;
    if (!cp.length) { E(G, w, 'Aucune illusion copiée'); return; }
    var k = cp[0];
    if (cp.length > 1) { var j = yield { who: w, kind: 'choice', prompt: 'Quelle illusion copiée déployer ?', options: cp.map(function (x) { return x === 'V' ? 'Velkor' : 'Ribana'; }), n: cp.length, def: 0 }; k = cp[j]; }
    cp.splice(cp.indexOf(k), 1);
    if (ctx.card && cp.length) ctx.card.pw = 29;
    yield* (k === 'V' ? P[8] : P[9])(G, w, ctx);
  };

  // ---- Fin de tour (règles du joueur humain appliquées aux deux) ----
  function endTurn(G, w) {
    if (G.lock === w) G.lock = null;
    if (!G.h[w].length) return finish(G, w, 'Tu n’as plus de cartes : tu gagnes !', 'L’adversaire n’a plus de cartes : tu perds !');
    G.h[w].forEach(function (c) { if (c.fz > 0) c.fz--; if (c.prot > 0) c.prot--; });
    G.act1 = 0; G.turn = w ^ 1; G.tn++;
  }

  function* flowActivate(G, w, i) {
    var c = G.h[w][i], p = c.pw, q = c.prot > 0 ? 0 : (COST[p] || 0);
    G.en[w] -= q; c.pw = 0; G.act1 = 1;
    E(G, w, 'Tu actives ' + (PWNAME[p] || 'un pouvoir'), 'L’adversaire active ' + (PWNAME[p] || 'un pouvoir'), { k: 'activate', power: p });
    if (G.st[w].blk > 0) { E(G, w, 'Pouvoir bloqué par l’anti-magie : énergie et pouvoir perdus', 'Le pouvoir de l’adversaire est bloqué par l’anti-magie'); return; }
    yield* P[p](G, w, { p: p, card: c });
  }
  function* flowBank(G, w) {
    var c1 = bc(G, w), c2 = bc(G, w);
    var k = yield { who: w, kind: 'draw2', prompt: 'Banque : garde une carte', options: [priv(c1), priv(c2)], n: 2, def: 0, secret: true };
    G.h[w].push(k ? c2 : c1);
    if (G.st[w].blk > 0) G.st[w].blk--;
    E(G, w, 'Tu pioches en banque', 'L’adversaire pioche en banque', { k: 'bank' });
    limits(G, w); if (G.over) return;
    endTurn(G, w);
  }
  function doPlay(G, w, i) {
    var c = G.h[w].splice(i, 1)[0], lost = c.pw; c.pw = 0;
    if (c.id !== 26) G.top = c; // le Joker ne change pas la carte du dessus
    G.st[w].pl[c.id] = 1;
    E(G, w, 'Tu joues une carte' + (lost ? ' (pouvoir perdu)' : ''), 'L’adversaire joue une carte' + (lost ? ' (pouvoir perdu)' : ''), { k: 'play', card: pub(c), lost: !!lost });
    if (G.st[w].blk > 0) G.st[w].blk--;
    endTurn(G, w);
  }

  // ---- Pilote des générateurs ----
  function drive(G, input) {
    var r = G.gen.next(input);
    if (G.over) { G.gen = null; G.pending = null; return; }
    if (r.done) { G.gen = null; G.pending = null; return; }
    G.pending = Object.assign({ id: G.pid++ }, r.value);
  }

  // ---- API ----
  function createGame(opts) {
    opts = opts || {};
    var seed = (opts.seed == null ? (Math.random() * 4294967296) : opts.seed) >>> 0;
    var G = { seed: seed, rng: seed, h: [[], []], st: [mkSt(), mkSt()], top: null, en: [START_EN, START_EN], lastc: [[], []], lock: null,
      turn: 0, first: 0, act1: 0, tn: 0, pid: 1, pending: null, gen: null, over: false, winner: null, reason: null, warp: [null, null],
      events: [], actions: [], moves: 0 };
    var ids = shuf(G, Array.from({ length: 26 }, function (_, i) { return i + 1; }));
    G.top = mkCard(G, ids.pop(), rnd(G, 2)); G.top.pw = 0;
    for (var p = 0; p < 2; p++) shuf(G, [0, 0, 0, 0, 1, 1, 1, 1]).forEach(function (c) { G.h[p].push(mkCard(G, ids.pop(), c)); });
    var f0 = rnd(G, 2); // toujours consommé : le rejeu doit suivre le même flux aléatoire
    G.first = opts.first == null ? f0 : opts.first; G.turn = G.first;
    G.opts = { first: G.first };
    E(G, G.first, 'Tirage au sort : tu commences !', 'Tirage au sort : l’adversaire commence !', { k: 'start' });
    return G;
  }

  function legalActions(G, p) {
    var out = [];
    if (G.over) return out;
    out.push({ t: 'resign' });
    if (G.pending) { if (G.pending.who === p) for (var k = 0; k < G.pending.n; k++) out.push({ t: 'choose', k: k }); return out; }
    if (G.turn !== p) return out;
    G.h[p].forEach(function (c, i) {
      if (canPlay(G, c)) out.push({ t: 'play', i: i });
      if (G.act1 === 0 && c.pw && !(c.fz > 0) && (c.prot > 0 ? 0 : (COST[c.pw] || 0)) <= G.en[p]) out.push({ t: 'activate', i: i });
    });
    out.push({ t: 'bank' });
    return out;
  }

  function apply(G, p, a) {
    if (G.over) return { ok: false, error: 'partie terminée' };
    var before = G.events.length;
    if (a.t === 'resign') {
      finish(G, p ^ 1, 'L’adversaire a abandonné : tu gagnes !', 'Tu as abandonné : tu perds');
    } else if (G.pending) {
      if (a.t !== 'choose' || G.pending.who !== p || !(a.k >= 0 && a.k < G.pending.n) || a.k !== (a.k | 0)) return { ok: false, error: 'décision attendue' };
      drive(G, a.k);
    } else {
      if (G.turn !== p) return { ok: false, error: 'pas ton tour' };
      if (a.t === 'play') {
        var c = G.h[p][a.i]; if (!c || !canPlay(G, c)) return { ok: false, error: 'carte injouable' };
        doPlay(G, p, a.i);
      } else if (a.t === 'activate') {
        var d = G.h[p][a.i];
        if (!d || !d.pw || d.fz > 0) return { ok: false, error: 'pas de pouvoir utilisable' };
        if (G.act1 >= 1) return { ok: false, error: 'un seul pouvoir par tour' };
        if ((d.prot > 0 ? 0 : (COST[d.pw] || 0)) > G.en[p]) return { ok: false, error: 'énergie insuffisante' };
        G.gen = flowActivate(G, p, a.i); drive(G);
      } else if (a.t === 'bank') {
        G.gen = flowBank(G, p); drive(G);
      } else return { ok: false, error: 'action inconnue' };
    }
    if (!G.over) limits(G, p);
    G.moves++; G.actions.push({ p: p, a: a });
    return { ok: true, events: G.events.slice(before) };
  }

  // Délai de tour dépassé : décision par défaut si on attend p, sinon le tour est passé
  function timeout(G, p) {
    if (G.over) return { ok: false, error: 'partie terminée' };
    if (G.pending && G.pending.who === p) return apply(G, p, { t: 'choose', k: G.pending.def | 0 });
    if (!G.pending && G.turn === p) {
      if (G.gen) G.gen = null;
      E(G, p, 'Délai dépassé : tour passé', 'Délai dépassé : l’adversaire passe son tour', { k: 'timeout' });
      endTurn(G, p); G.moves++; G.actions.push({ p: p, a: { t: 'timeout' } });
      return { ok: true, events: [G.events[G.events.length - 1]] };
    }
    return { ok: false, error: 'rien à expirer' };
  }
  // Temps de partie écoulé : moins de cartes gagne, égalité = nul (winner null)
  function matchTimeout(G) {
    if (G.over) return { ok: false, error: 'partie terminée' };
    var a = G.h[0].length, b = G.h[1].length;
    if (a === b) finish(G, null, 'Temps écoulé : égalité', 'Temps écoulé : égalité');
    else { var w = a < b ? 0 : 1; finish(G, w, 'Temps écoulé : tu as moins de cartes, tu gagnes !', 'Temps écoulé : tu as plus de cartes, tu perds !'); }
    G.actions.push({ p: 0, a: { t: 'matchTimeout' } });
    return { ok: true, events: [G.events[G.events.length - 1]] };
  }

  // Ce que le joueur p a le droit de voir (rien de la main adverse, ni des décisions de l'autre)
  function view(G, p, sinceEvent) {
    var o = p ^ 1, real = G.h[o].length, so = G.st[o], s = G.st[p];
    var oppCount = (so.one && real > 0) ? 1 : real;
    var pend = null;
    if (G.pending) pend = G.pending.who === p ? G.pending : { id: G.pending.id, waiting: true, who: G.pending.who };
    var evs = G.events.filter(function (e) { return (sinceEvent == null || e.n >= sinceEvent) && (e.vis === 'all' || e.vis === p); })
      .map(function (e) { var r = {}; for (var k in e) if (k !== 'me' && k !== 'opp' && k !== 'who' && k !== 'vis') r[k] = e[k]; r.text = e.me != null ? text(e, p) : undefined; r.mine = e.who === p; return r; });
    return {
      you: p, turn: G.turn, myTurn: G.turn === p && !G.over, tn: G.tn, over: G.over, winner: G.winner, first: G.first,
      top: pub(G.top), hand: G.h[p].map(priv), oppCount: oppCount, en: G.en[p], oppEn: G.en[o],
      me: { sh: s.sh, ref: s.ref, blk: s.blk, one: s.one, cp: s.cp.slice() }, act1: G.act1, lockedForMe: G.lock === p,
      myWarp: G.warp[p], pending: pend, events: evs, nextEvent: G.events.length
    };
  }

  function replay(seed, first, actions) {
    var G = createGame({ seed: seed, first: first });
    for (var i = 0; i < actions.length; i++) {
      var x = actions[i], r;
      if (x.a.t === 'timeout') r = timeout(G, x.p); else if (x.a.t === 'matchTimeout') r = matchTimeout(G); else r = apply(G, x.p, x.a);
      if (!r.ok) throw new Error('replay: action ' + i + ' rejetée (' + r.error + ')');
    }
    return G;
  }

  return { createGame: createGame, legalActions: legalActions, apply: apply, view: view, timeout: timeout, matchTimeout: matchTimeout, replay: replay,
    canPlay: canPlay, COST: COST, RK: RK, PHYS: PHYS, PWNAME: PWNAME, HAS_PW: HAS_PW, MAXC: MAXC, setNames: function (n) { NAMES = n || {}; } };
});
