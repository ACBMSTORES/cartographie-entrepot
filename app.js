/* global THREE */
(async function () {
  "use strict";

  // ---------- 1. LOAD + PARSE DATA ----------
  // emplacements.txt is a pipe/newline delimited file, fetched at runtime (not
  // embedded) so an automated job can refresh just this one small file —
  // columns: emplacement|position|niveau|area|statut|allee|longueur|largeur|hauteur|actif|poids|typestockage|statuttravee|dstloc
  let RAW_DATA, META;
  try {
    [RAW_DATA, META] = await Promise.all([
      fetch("./emplacements.txt", { cache: "no-store" }).then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.text();
      }),
      fetch("./meta.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    ]);
  } catch (err) {
    document.getElementById("loading").textContent = "Erreur de chargement des données (emplacements.txt) : " + err.message;
    return;
  }

  const lines = RAW_DATA.replace(/\r/g, "").trim().split("\n");
  const N = lines.length;

  const emplacements = new Array(N);
  const positionArr = new Int32Array(N);
  const niveauArr = new Int32Array(N);
  const areaArr = new Array(N); // e.g. 'BJ-STOCK', 'BJ-PICK', 'AU-STOCK', 'AU-PICK'
  const statutArr = new Array(N); // 'E','F','P','I','X'
  const alleeArr = new Array(N);
  const lArr = new Float32Array(N);
  const wArr = new Float32Array(N);
  const hArr = new Float32Array(N);
  const actifArr = new Uint8Array(N);
  const poidsArr = new Int32Array(N);
  const stypeArr = new Array(N);
  const statutTraveeArr = new Array(N); // 'Libre' / 'Occupé' for BJ-E../BJ-R.. dock-lane rows, '' otherwise
  const dstlocArr = new Array(N);

  for (let i = 0; i < N; i++) {
    const f = lines[i].split("|");
    emplacements[i] = f[0];
    positionArr[i] = parseInt(f[1], 10) || 0;
    niveauArr[i] = parseInt(f[2], 10) || 0;
    areaArr[i] = f[3] || "NON_DEFINI";
    statutArr[i] = f[4];
    alleeArr[i] = f[5];
    lArr[i] = parseFloat(f[6]);
    wArr[i] = parseFloat(f[7]);
    hArr[i] = parseFloat(f[8]);
    actifArr[i] = parseInt(f[9], 10);
    poidsArr[i] = parseInt(f[10], 10) || 0;
    stypeArr[i] = f[11] || "NON_DEFINI";
    statutTraveeArr[i] = f[12] || "";
    dstlocArr[i] = f[13] || "";
  }

  // ---------- 2. BUILD SPATIAL LAYOUT ----------
  // No explicit X/Y/Z is present in the source file, so we reconstruct a
  // schematic-but-consistent layout from allee (aisle code) + position (slot
  // along the aisle) + niveau (shelf level). The 10 "cellules" (block letters
  // A-J found in the allee codes) are arranged on the floor exactly as in the
  // reference plan: A,B,C,D on the front row, E,F,G,H behind them, and I,J as
  // two tall cells spanning the full depth on the right-hand side.
  const alleeSet = new Set(alleeArr);
  alleeSet.delete("");
  const alleeList = Array.from(alleeSet).sort();

  // group by first letter (cellule) then second letter (sub-aisle)
  const blocks = new Map(); // cellule letter -> Set(subLetters)
  alleeList.forEach((a) => {
    const b = a[0] || "?";
    const sub = a[1] || "?";
    if (!blocks.has(b)) blocks.set(b, new Set());
    blocks.get(b).add(sub);
  });

  const GAP = 0.5; // requested clearance between two neighbouring emplacements, in meters
  const SLOT_PITCH = 0.8 + GAP;

  let maxHauteur = 1;
  for (let i = 0; i < N; i++) if (hArr[i] > maxHauteur) maxHauteur = hArr[i];
  const LEVEL_HEIGHT = maxHauteur / 100 + GAP; // meters per shelf level, sized off the tallest box so levels never overlap

  const subsOf = (letter) => Array.from(blocks.get(letter) || []).sort();
  const maxPositionOf = (letter) => {
    let m = 1;
    for (let i = 0; i < N; i++) if (alleeArr[i][0] === letter && positionArr[i] > m) m = positionArr[i];
    return m;
  };

  // Each cellule's footprint is taken from the site plan ("Plan du site —
  // repérage des zones"), as [left, top, right, bottom] pixels on that image.
  // World axes: z grows toward the top of the plan and x grows toward its
  // LEFT, so a camera looking toward +z shows the plan the right way round.
  const SITE_SCALE = 1.1; // meters per plan pixel (puts N/M about 100 m from J)
  const SITE_PLAN = {
    L: [70, 128, 182, 176], K: [70, 176, 182, 242], M: [182, 128, 272, 232], N: [236, 234, 300, 268],
    J: [387, 125, 480, 282], I: [480, 125, 572, 282],
    H: [574, 149, 662, 234], G: [662, 149, 753, 234], F: [753, 149, 842, 234], E: [842, 149, 933, 234],
    D: [574, 234, 662, 320], C: [662, 234, 753, 320], B: [753, 234, 842, 320], A: [842, 234, 933, 320],
  };
  const CELL_MARGIN = 2; // keeps neighbouring cellules visually distinct
  const FAR_RESERVE = { F: 16, G: 16 }; // room for the 190-198 lanes inside F and G

  const cellOrigin = new Map(); // cellule letter -> {x, z, width, depth, rotated}
  Object.entries(SITE_PLAN).forEach(([letter, [left, top, right, bottom]]) => {
    cellOrigin.set(letter, {
      x: (933 - right) * SITE_SCALE + CELL_MARGIN,
      z: (320 - bottom) * SITE_SCALE + CELL_MARGIN,
      width: (right - left) * SITE_SCALE - 2 * CELL_MARGIN,
      depth: (bottom - top) * SITE_SCALE - 2 * CELL_MARGIN,
      rotated: letter === "N", // N's aisles run perpendicular to all others
    });
  });

  const CELLULE_COLOR = {
    A: "#4f86c6", B: "#7fa96b", C: "#efc94c", D: "#ef8a76",
    E: "#b39ddb", F: "#5bc8e8", G: "#e399b8", H: "#f2a73b",
    I: "#94a3ad", J: "#6fcf97",
    N: "#ffd166", K: "#ef476f", M: "#06d6a0", L: "#118ab2",
  };

  // An aisle has two facing racks: even positions on its left, odd on its
  // right (as seen on the plan), so it is only maxPosition / 2 slots long.
  const alleeY = new Map(); // allee code -> {x, z, slotPitch, rackOffset, rotated}
  blocks.forEach((subsSet, letter) => {
    const cell = cellOrigin.get(letter);
    if (!cell) return; // unexpected block letter outside the site plan
    const subs = subsOf(letter);
    const slots = Math.ceil(maxPositionOf(letter) / 2);
    const aislePitch = (cell.rotated ? cell.depth : cell.width) / subs.length;
    const length = cell.rotated ? cell.width : cell.depth - (FAR_RESERVE[letter] || 0);
    const rackOffset = Math.min(aislePitch * 0.22, 1.5);
    subs.forEach((sub, idx) => {
      alleeY.set(letter + sub, {
        x: cell.rotated ? cell.x : cell.x + (idx + 0.5) * aislePitch, // A on the plan's right, then leftward
        z: cell.rotated ? cell.z + (idx + 0.5) * aislePitch : cell.z,
        slotPitch: length / slots,
        rackOffset,
        rotated: cell.rotated,
      });
    });
  });
  // special/junk locations with no allee -> put in a dedicated far corner
  const JUNK_ORIGIN = { x: -20, z: -20 };

  // ---------- 2b. RECEPTION/EXPEDITION DOCK LANES ("travées") ----------
  // These rows (area BJ-TRAVEXP/BJ-TRAVREC/AU-TRAVEXP/AU-TRAVREC) carry no
  // allee/position from the source export — the dock-lane number and pallet
  // slot are only encoded in the emplacement code itself, e.g. "BJ-E30A" =
  // expedition, lane 30, slot A. BJ-E and BJ-R codes name the exact same
  // physical lanes (expedition/reception are just two WMS-side views of the
  // same dock door), so both sides share one number+letter -> lane mapping,
  // landing on identical coordinates for any given lane.
  //
  // Per "Visual Map extension V1.xlsm" (a cell-per-slot floor plan): each
  // number+letter is its own narrow lane, long enough to queue several
  // pallets, drawn side by side with other letters of the same number (e.g.
  // R45 alone spans 24 parallel lanes, R45X..R45A). Numbers 56-70 sit at
  // cellule J's near/entrance edge and 45-54 at I's (that's the only range
  // the plan documents; 56 is skipped there on purpose). Everything else
  // (1-44 along E-H, 71-98 at K/M, 190-198 sandwiched in F/G) comes from the
  // operator directly, not the plan. A handful of codes (BJ-ED.., BJ-T01..,
  // ANOM/AUDIT) don't fit the number+letter pattern at all and are left
  // unpositioned.
  const TRAVEE_RE = /^BJ-[ER](\d{2,3})([A-Z])$/;
  const TRAVEE_LANE_WIDTH = 1.3; // one lane per lettered pallet queue, side by side
  const TRAVEE_LANE_DEPTH = 13; // lane length, long enough to queue ~11 pallets
  const TRAVEE_LANE_HEIGHT = 0.2; // flat ground marking, not a shelved pallet — matches the 0.2 floor applied to every box's height below
  const TRAVEE_GAP = 5; // clearance between a cellule's edge and the lane row, leaves room for the aisle names
  const TRAVEE_BLOCK_GAP = 0.5; // meters between two blocks of lanes
  const TRAVEE_SPECIAL_INSET = 1; // how far inside the cellule's edge the 190-198 strip sits

  function range(a, b) { // inclusive
    const out = [];
    for (let n = a; n <= b; n++) out.push(n);
    return out;
  }
  const lettersByNumber = new Map(); // travée number -> Set(letter)
  for (let i = 0; i < N; i++) {
    const m = TRAVEE_RE.exec(emplacements[i]);
    if (!m) continue;
    const num = parseInt(m[1], 10);
    if (!lettersByNumber.has(num)) lettersByNumber.set(num, new Set());
    lettersByNumber.get(num).add(m[2]);
  }
  const presentOnly = (nums) => nums.filter((n) => lettersByNumber.has(n));
  const jNums = presentOnly(range(56, 70)); // 70 on the plan's left, 56 on its right, at J's near edge
  const iNums = presentOnly(range(45, 54)); // 54 on the plan's left, 45 on its right, at I's near edge
  const eNums = presentOnly(range(1, 44)); // spread over E,F,G,H (1 on the plan's right) — confirmed by operator
  const secondNums = presentOnly(range(71, 98).reverse()); // 98 down to 71, decreasing from M to K, at their near edge — confirmed by operator
  const specialNums = presentOnly(range(190, 198)); // sandwiched in F,G — confirmed by operator

  // numbers -> cellule; lanes are laid out toward +x (right to left on the
  // plan) in blocks of up to 3 touching lanes (A-C, D-F, ... of one number),
  // with the real 50 cm gap between two blocks.
  // edge: 'near' (bottom of the cellule on the plan), 'far' (its top), or
  // 'sandwich' (just inside the top edge, beyond the picking racks).
  const traveeLane = new Map(); // "number|letter" -> {x, width, letter (cellule), edge}
  function placeTraveeGroup(numbers, cellules, edge, letterOrder, spans) {
    const perGroup = Math.ceil(numbers.length / cellules.length);
    cellules.forEach((celluleLetter, gi) => {
      const cell = cellOrigin.get(celluleLetter);
      const group = numbers.slice(gi * perGroup, (gi + 1) * perGroup);
      if (!cell || !group.length) return;
      const span = spans && spans[celluleLetter]; // [start, length] the lanes must fit in
      const lanes = []; // {num, letter, block}
      group.forEach((num) => {
        const laneLetters = Array.from(lettersByNumber.get(num)).sort();
        if (letterOrder === "desc") laneLetters.reverse();
        laneLetters.forEach((letter) => {
          lanes.push({ num, letter, block: num + "/" + Math.floor((letter.charCodeAt(0) - 65) / 3) });
        });
      });
      const gaps = new Set(lanes.map((l) => l.block)).size - 1;
      const width = span ? Math.min(TRAVEE_LANE_WIDTH, (span[1] - gaps * TRAVEE_BLOCK_GAP) / lanes.length) : TRAVEE_LANE_WIDTH;
      let cursor = span ? span[0] : cell.x;
      lanes.forEach((l, k) => {
        if (k && l.block !== lanes[k - 1].block) cursor += TRAVEE_BLOCK_GAP;
        traveeLane.set(l.num + "|" + l.letter, { x: cursor + width / 2, width, letter: celluleLetter, edge });
        cursor += width;
      });
    });
  }
  placeTraveeGroup(jNums, ["J"], "near");
  placeTraveeGroup(iNums, ["I"], "near");
  const efgh = ["E", "F", "G", "H"];
  placeTraveeGroup(eNums, efgh, "far", "asc",
    Object.fromEntries(efgh.map((c) => [c, [cellOrigin.get(c).x, cellOrigin.get(c).width]])));
  // M->K runs in decreasing number order, and the letters within each number
  // follow the same direction (BJ-R76D comes before BJ-R76A going M to K).
  // M's lanes must stay clear of N, which sits below M's right-hand part.
  const mCell = cellOrigin.get("M"), nCell = cellOrigin.get("N"), kCell = cellOrigin.get("K");
  const mStart = nCell.x + nCell.width + CELL_MARGIN;
  placeTraveeGroup(secondNums, ["M", "K"], "near", "desc", {
    M: [mStart, mCell.x + mCell.width - mStart],
    K: [kCell.x, kCell.width],
  });
  placeTraveeGroup(specialNums, ["F", "G"], "sandwich");

  const traveeXZ = new Map(); // emplacement code -> {x, z}
  for (let i = 0; i < N; i++) {
    const m = TRAVEE_RE.exec(emplacements[i]);
    if (!m) continue;
    const lane = traveeLane.get(parseInt(m[1], 10) + "|" + m[2]);
    if (!lane) continue;
    const origin = cellOrigin.get(lane.letter);
    let z;
    if (lane.edge === "near") z = origin.z - TRAVEE_GAP - TRAVEE_LANE_DEPTH / 2;
    else if (lane.edge === "sandwich") z = origin.z + origin.depth - TRAVEE_SPECIAL_INSET - TRAVEE_LANE_DEPTH / 2;
    else z = origin.z + origin.depth + TRAVEE_GAP + TRAVEE_LANE_DEPTH / 2;
    traveeXZ.set(emplacements[i], { x: lane.x, z, width: lane.width, cell: lane.letter });
  }

  // ---------- 3. COMPUTE PER-INSTANCE TRANSFORMS + COLORS ----------
  const STATUT_COLOR = {
    E: 0x2ecc71, // empty - green
    F: 0xe74c3c, // full - red
    P: 0xf39c12, // partial - orange
    I: 0x9b59b6, // unknown/blocked - purple
    X: 0x7f8c8d, // fallback
  };
  const TRAVEE_STATUT_COLOR = {
    Libre: 0x2ecc71, // free - green, same hue as an empty storage slot
    "Occupé": 0xe74c3c, // occupied - red, same hue as a full storage slot
  };
  const posX = new Float32Array(N);
  const posY = new Float32Array(N);
  const posZ = new Float32Array(N);
  const dimX = new Float32Array(N);
  const dimY = new Float32Array(N);
  const dimZ = new Float32Array(N);
  const colorArr = new Float32Array(N * 3);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

  for (let i = 0; i < N; i++) {
    const trv = traveeXZ.get(emplacements[i]);
    // Dock lanes are flat ground markings, not shelved pallets — the source
    // export has no real dimensions for them (a 9999999 sentinel). Overwrite
    // l/w/h in place (not just the render-time dim arrays) so the base-height
    // math below and the details panel both stay consistent with what's drawn.
    if (trv) {
      lArr[i] = TRAVEE_LANE_DEPTH * 100;
      wArr[i] = Math.round(trv.width * 100);
      hArr[i] = TRAVEE_LANE_HEIGHT * 100;
    }
    const aisle = trv ? null : alleeY.get(alleeArr[i]);
    let x, y, along = 0;
    if (trv) {
      x = trv.x;
      y = trv.z;
    } else if (aisle) {
      along = (Math.max(1, Math.ceil(positionArr[i] / 2)) - 0.5) * aisle.slotPitch;
      const side = positionArr[i] % 2 ? -aisle.rackOffset : aisle.rackOffset;
      x = aisle.rotated ? aisle.x + along : aisle.x + side;
      y = aisle.rotated ? aisle.z + side : aisle.z + along;
    } else {
      x = JUNK_ORIGIN.x;
      y = JUNK_ORIGIN.z + positionArr[i] * SLOT_PITCH;
    }
    const z = niveauArr[i] * LEVEL_HEIGHT + hArr[i] / 200; // base + half height

    posX[i] = x;
    posY[i] = z; // three.js Y = up
    posZ[i] = y; // three.js Z = warehouse depth

    const across = Math.max(0.3, wArr[i] / 100);
    let deep = Math.max(0.3, lArr[i] / 100);
    if (aisle) deep = Math.min(deep, aisle.slotPitch * 0.9); // never overlap the next slot
    dimX[i] = trv ? wArr[i] / 100 * 0.96 : aisle && aisle.rotated ? deep : across;
    // BJ-E and BJ-R share a lane: the occupied one is drawn a bit taller so it shows
    dimY[i] = Math.max(0.2, hArr[i] / 100) + (trv && statutTraveeArr[i] !== "Libre" ? 0.04 : 0);
    dimZ[i] = trv ? lArr[i] / 100 * 0.95 : aisle && aisle.rotated ? across : deep;

    const c = statutTraveeArr[i]
      ? TRAVEE_STATUT_COLOR[statutTraveeArr[i]] || STATUT_COLOR.X
      : STATUT_COLOR[statutArr[i]] || STATUT_COLOR.X;
    const r = ((c >> 16) & 255) / 255, g = ((c >> 8) & 255) / 255, b = (c & 255) / 255;
    colorArr[i * 3] = r;
    colorArr[i * 3 + 1] = g;
    colorArr[i * 3 + 2] = b;

    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  // ---------- 4. THREE.JS SCENE ----------
  const canvasHost = document.getElementById("scene-host");
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0e1420);

  const centerX = (minX + maxX) / 2;
  const centerZ = (minY + maxY) / 2;
  const spanDiag = Math.sqrt(Math.pow(maxX - minX, 2) + Math.pow(maxY - minY, 2));

  scene.fog = new THREE.Fog(0x0e1420, spanDiag * 1.2, spanDiag * 4);

  const camera = new THREE.PerspectiveCamera(55, 1, 1, spanDiag * 12);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  canvasHost.appendChild(renderer.domElement);

  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxDistance = spanDiag * 5;
  controls.minDistance = 2;
  controls.update();

  scene.add(new THREE.AmbientLight(0xffffff, 0.65));
  const sun = new THREE.DirectionalLight(0xffffff, 0.9);
  sun.position.set(centerX + 60, 120, centerZ + 40);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0x88aaff, 0.25);
  fill.position.set(centerX - 60, 40, centerZ - 60);
  scene.add(fill);

  // ground grid
  const gridSize = Math.max(maxX - minX, maxY - minY) + 40;
  const grid = new THREE.GridHelper(gridSize, Math.round(gridSize / 5), 0x2c3e50, 0x1a2432);
  grid.position.set(centerX, -0.05, centerZ);
  scene.add(grid);

  // ---------- 5. INSTANCED MESHES (active / inactive) ----------
  const activeIdx = [];
  const inactiveIdx = [];
  for (let i = 0; i < N; i++) (actifArr[i] ? activeIdx : inactiveIdx).push(i);

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  boxGeo.translate(0, 0.5, 0); // pivot at base

  // NOTE: instanceColor is applied automatically by three.js whenever
  // InstancedMesh.instanceColor is set — do NOT set material.vertexColors
  // here, that flag instead expects a per-vertex geometry "color" attribute
  // (which this box geometry doesn't have) and would multiply everything to black.
  const activeMat = new THREE.MeshLambertMaterial({});
  const inactiveMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.18, depthWrite: false });

  // Position and scale for every instance are kept in plain typed arrays and
  // re-applied directly (never read back via getMatrixAt+decompose): once an
  // instance's scale is set to 0 to hide it, decompose() divides by that zero
  // scale internally and permanently corrupts the matrix with NaN, so it can
  // never be shown again. Composing fresh from stored numbers avoids that.
  function buildMesh(idxList, material) {
    const mesh = new THREE.InstancedMesh(boxGeo, material, idxList.length);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(idxList.length * 3), 3);
    const basePos = new Float32Array(idxList.length * 3);
    const baseScale = new Float32Array(idxList.length * 3);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    for (let k = 0; k < idxList.length; k++) {
      const i = idxList[k];
      const px = posX[i], py = posY[i] - hArr[i] / 200, pz = posZ[i];
      const sx = dimX[i], sy = dimY[i], sz = dimZ[i];
      basePos[k * 3] = px; basePos[k * 3 + 1] = py; basePos[k * 3 + 2] = pz;
      baseScale[k * 3] = sx; baseScale[k * 3 + 1] = sy; baseScale[k * 3 + 2] = sz;
      m.compose(new THREE.Vector3(px, py, pz), q, new THREE.Vector3(sx, sy, sz));
      mesh.setMatrixAt(k, m);
      mesh.instanceColor.setXYZ(k, colorArr[i * 3], colorArr[i * 3 + 1], colorArr[i * 3 + 2]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
    mesh.frustumCulled = false;
    return { mesh, basePos, baseScale };
  }

  const activeBuild = buildMesh(activeIdx, activeMat);
  const inactiveBuild = buildMesh(inactiveIdx, inactiveMat);
  const activeMesh = activeBuild.mesh;
  const inactiveMesh = inactiveBuild.mesh;
  scene.add(activeMesh);
  scene.add(inactiveMesh);

  const activePos = activeBuild.basePos, activeScale = activeBuild.baseScale;
  const inactivePos = inactiveBuild.basePos, inactiveScale = inactiveBuild.baseScale;

  // reverse lookup so a click/search on emplacement index i can find which
  // InstancedMesh + slot it lives in, to recolor it as "selected".
  const instanceLookup = new Array(N);
  activeIdx.forEach((i, k) => (instanceLookup[i] = { mesh: activeMesh, k }));
  inactiveIdx.forEach((i, k) => (instanceLookup[i] = { mesh: inactiveMesh, k }));

  const HIGHLIGHT_COLOR = [1, 1, 1]; // pure white — the only hue-free option, so it can't drift toward looking like any statut color under shading, and gives max contrast against the dark scene
  let selected = null; // { i, mesh, k, r, g, b } — original color kept for revert

  // a selected dock lane gets a white block on top: recoloring the instance
  // alone is invisible when the other code of the same lane is drawn over it
  const laneHighlight = new THREE.Mesh(boxGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
  laneHighlight.visible = false;
  scene.add(laneHighlight);

  function clearSelection() {
    laneHighlight.visible = false;
    if (!selected) return;
    selected.mesh.instanceColor.setXYZ(selected.k, selected.r, selected.g, selected.b);
    selected.mesh.instanceColor.needsUpdate = true;
    selected = null;
  }

  function selectEmplacement(i) {
    clearSelection();
    const loc = instanceLookup[i];
    if (!loc) return;
    const r = colorArr[i * 3], g = colorArr[i * 3 + 1], b = colorArr[i * 3 + 2];
    loc.mesh.instanceColor.setXYZ(loc.k, HIGHLIGHT_COLOR[0], HIGHLIGHT_COLOR[1], HIGHLIGHT_COLOR[2]);
    loc.mesh.instanceColor.needsUpdate = true;
    selected = { i, mesh: loc.mesh, k: loc.k, r, g, b };
    if (traveeXZ.has(emplacements[i])) {
      laneHighlight.position.set(posX[i], 0, posZ[i]);
      laneHighlight.scale.set(dimX[i], 0.6, dimZ[i]);
      laneHighlight.visible = true;
    }
  }

  // ---------- 5b. LABELS (cellule letters + aisle names) ----------
  let maxShelfTop = 0;
  for (let i = 0; i < N; i++) {
    const top = niveauArr[i] * LEVEL_HEIGHT + hArr[i] / 100;
    if (top > maxShelfTop) maxShelfTop = top;
  }

  function makeTextSprite(text, { fontPx = 120, color = "#ffffff", bg = null, worldHeight = 3 } = {}) {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.font = `bold ${fontPx}px -apple-system, Segoe UI, Arial, sans-serif`;
    const textW = ctx.measureText(text).width;
    canvas.width = Math.ceil(textW + fontPx * 0.6);
    canvas.height = Math.ceil(fontPx * 1.4);
    ctx.font = `bold ${fontPx}px -apple-system, Segoe UI, Arial, sans-serif`;
    if (bg) {
      ctx.fillStyle = bg;
      const r = fontPx * 0.25;
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.arcTo(canvas.width, 0, canvas.width, canvas.height, r);
      ctx.arcTo(canvas.width, canvas.height, 0, canvas.height, r);
      ctx.arcTo(0, canvas.height, 0, 0, r);
      ctx.arcTo(0, 0, canvas.width, 0, r);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = color;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, canvas.width / 2, canvas.height / 2);

    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    const mat = new THREE.SpriteMaterial({ map: texture, depthTest: false, transparent: true });
    const sprite = new THREE.Sprite(mat);
    const aspect = canvas.width / canvas.height;
    sprite.scale.set(worldHeight * aspect, worldHeight, 1);
    return sprite;
  }

  const labelGroup = new THREE.Group();
  scene.add(labelGroup);

  // large cellule letter, floating above each of the 10 zones
  cellOrigin.forEach((origin, letter) => {
    const cx = origin.x + origin.width / 2;
    const cz = origin.z + origin.depth / 2;
    const sprite = makeTextSprite(letter, {
      fontPx: 160,
      color: "#ffffff",
      bg: CELLULE_COLOR[letter] || "#546e7a",
      worldHeight: 14,
    });
    sprite.position.set(cx, maxShelfTop + 6, cz);
    sprite.renderOrder = 2;
    labelGroup.add(sprite);
  });

  // smaller aisle code, painted on the floor just before each aisle's first slot
  alleeY.forEach((aisle, code) => {
    const text = makeTextSprite(code, { fontPx: 90, color: "#ffe066", worldHeight: 3 });
    const map = text.material.map;
    map.anisotropy = renderer.capabilities.getMaxAnisotropy(); // stays sharp at a grazing angle
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(text.scale.x, text.scale.y),
      new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false })
    );
    label.rotation.set(-Math.PI / 2, 0, Math.PI); // flat, readable from the default view
    label.position.set(aisle.rotated ? aisle.x - 3 : aisle.x, 0.05, aisle.rotated ? aisle.z : aisle.z - 1.8);
    labelGroup.add(label);
  });

  document.getElementById("f-labels").addEventListener("change", (e) => {
    labelGroup.visible = e.target.checked;
  });

  // ---------- 5b2. ZONE FILTER (built from whatever area values are present in the data) ----------
  const zoneValues = Array.from(new Set(areaArr)).sort();
  const zoneContainer = document.getElementById("f-zone-container");
  zoneValues.forEach((z) => {
    const row = document.createElement("div");
    row.className = "row";
    const id = "f-zone-" + z.replace(/[^A-Z0-9]/gi, "_");
    row.innerHTML = '<input type="checkbox" id="' + id + '" checked data-zone="' + z + '"><label for="' + id + '" title="' + z + '">' + z + "</label>";
    zoneContainer.appendChild(row);
  });
  const zoneCheckboxes = Array.from(zoneContainer.querySelectorAll("input[type=checkbox]"));
  document.getElementById("zone-all").addEventListener("click", (e) => {
    e.preventDefault();
    zoneCheckboxes.forEach((cb) => (cb.checked = true));
    applyFilters();
  });
  document.getElementById("zone-none").addEventListener("click", (e) => {
    e.preventDefault();
    zoneCheckboxes.forEach((cb) => (cb.checked = false));
    applyFilters();
  });

  // ---------- 5c. STORAGE TYPE FILTER (built from whatever values are present in the data) ----------
  const storageTypes = Array.from(new Set(stypeArr)).sort();
  const typeContainer = document.getElementById("f-type-container");
  storageTypes.forEach((t) => {
    const row = document.createElement("div");
    row.className = "row";
    const id = "f-type-" + t.replace(/[^A-Z0-9]/gi, "_");
    row.innerHTML = '<input type="checkbox" id="' + id + '" checked data-type="' + t + '"><label for="' + id + '" title="' + t + '">' + t + "</label>";
    typeContainer.appendChild(row);
  });
  const typeCheckboxes = Array.from(typeContainer.querySelectorAll("input[type=checkbox]"));
  document.getElementById("type-all").addEventListener("click", (e) => {
    e.preventDefault();
    typeCheckboxes.forEach((cb) => (cb.checked = true));
    applyFilters();
  });
  document.getElementById("type-none").addEventListener("click", (e) => {
    e.preventDefault();
    typeCheckboxes.forEach((cb) => (cb.checked = false));
    applyFilters();
  });

  function applyFilters() {
    const wantStatut = {
      E: document.getElementById("f-e").checked,
      F: document.getElementById("f-f").checked,
      P: document.getElementById("f-p").checked,
      I: document.getElementById("f-i").checked,
    };
    const wantTravee = {
      Libre: document.getElementById("f-trav-libre").checked,
      "Occupé": document.getElementById("f-trav-occupe").checked,
    };
    const alleeFilter = document.getElementById("f-allee").value.trim().toUpperCase();
    const showInactive = document.getElementById("f-inactive").checked;
    inactiveMesh.visible = showInactive;

    const wantZone = {};
    zoneCheckboxes.forEach((cb) => (wantZone[cb.dataset.zone] = cb.checked));
    const wantType = {};
    typeCheckboxes.forEach((cb) => (wantType[cb.dataset.type] = cb.checked));

    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    function pass(i) {
      if (!wantZone[areaArr[i]]) return false;
      const st = statutArr[i];
      if (wantStatut.hasOwnProperty(st) && !wantStatut[st]) return false;
      if (!wantType[stypeArr[i]]) return false;
      const ts = statutTraveeArr[i];
      if (ts && !wantTravee[ts]) return false;
      if (alleeFilter && !alleeArr[i].toUpperCase().includes(alleeFilter)) return false;
      return true;
    }

    function applyTo(mesh, idxList, pos, scale) {
      for (let k = 0; k < idxList.length; k++) {
        const i = idxList[k];
        const visible = pass(i);
        const sx = visible ? scale[k * 3] : 0, sy = visible ? scale[k * 3 + 1] : 0, sz = visible ? scale[k * 3 + 2] : 0;
        m.compose(
          new THREE.Vector3(pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2]),
          q,
          new THREE.Vector3(sx, sy, sz)
        );
        mesh.setMatrixAt(k, m);
      }
      mesh.instanceMatrix.needsUpdate = true;
    }

    applyTo(activeMesh, activeIdx, activePos, activeScale);
    applyTo(inactiveMesh, inactiveIdx, inactivePos, inactiveScale);

    updateStats();
  }

  // ---------- 6. STATS ----------
  function updateStats() {
    let total = 0, act = 0, inact = 0, e = 0, f = 0, p = 0, other = 0, stock = 0, pick = 0;
    const wantZone = {};
    zoneCheckboxes.forEach((cb) => (wantZone[cb.dataset.zone] = cb.checked));
    const wantStatut = {
      E: document.getElementById("f-e").checked,
      F: document.getElementById("f-f").checked,
      P: document.getElementById("f-p").checked,
      I: document.getElementById("f-i").checked,
    };
    const alleeFilter = document.getElementById("f-allee").value.trim().toUpperCase();
    const wantType = {};
    typeCheckboxes.forEach((cb) => (wantType[cb.dataset.type] = cb.checked));
    const wantTravee = {
      Libre: document.getElementById("f-trav-libre").checked,
      "Occupé": document.getElementById("f-trav-occupe").checked,
    };
    for (let i = 0; i < N; i++) {
      const a = areaArr[i];
      if (!wantZone[a]) continue;
      const st = statutArr[i];
      if (wantStatut.hasOwnProperty(st) && !wantStatut[st]) continue;
      if (!wantType[stypeArr[i]]) continue;
      const ts = statutTraveeArr[i];
      if (ts && !wantTravee[ts]) continue;
      if (alleeFilter && !alleeArr[i].toUpperCase().includes(alleeFilter)) continue;
      total++;
      if (actifArr[i]) act++; else inact++;
      if (st === "E") e++; else if (st === "F") f++; else if (st === "P") p++; else other++;
      if (a.includes("STOCK")) stock++; else if (a.includes("PICK")) pick++;
    }
    document.getElementById("stat-total").textContent = total.toLocaleString("fr-FR");
    document.getElementById("stat-active").textContent = act.toLocaleString("fr-FR");
    document.getElementById("stat-inactive").textContent = inact.toLocaleString("fr-FR");
    document.getElementById("stat-e").textContent = e.toLocaleString("fr-FR");
    document.getElementById("stat-f").textContent = f.toLocaleString("fr-FR");
    document.getElementById("stat-p").textContent = p.toLocaleString("fr-FR");
    document.getElementById("stat-stock").textContent = stock.toLocaleString("fr-FR");
    document.getElementById("stat-pick").textContent = pick.toLocaleString("fr-FR");
    const fillPct = total ? Math.round(((f + p * 0.5) / total) * 100) : 0;
    document.getElementById("stat-fillpct").textContent = fillPct + "%";
  }

  ["f-e", "f-f", "f-p", "f-i", "f-inactive", "f-trav-libre", "f-trav-occupe"].forEach((id) => {
    document.getElementById(id).addEventListener("change", applyFilters);
  });
  zoneCheckboxes.forEach((cb) => cb.addEventListener("change", applyFilters));
  typeCheckboxes.forEach((cb) => cb.addEventListener("change", applyFilters));
  document.getElementById("f-allee").addEventListener("input", applyFilters);

  // Typing an allee code only filters visibility (live, on every keystroke);
  // flying the camera there is a separate explicit action so partial input
  // while typing doesn't yank the view around. This frames the WHOLE matched
  // aisle (its near end AND its far end), which is the easiest way to reach
  // "the last emplacements" of a long aisle without hunting for it manually.
  function goToAllee() {
    const filter = document.getElementById("f-allee").value.trim().toUpperCase();
    const msg = document.getElementById("search-msg");
    if (!filter) return;
    let minPX = Infinity, maxPX = -Infinity, minPZ = Infinity, maxPZ = -Infinity, count = 0;
    for (let i = 0; i < N; i++) {
      if (!alleeArr[i].toUpperCase().includes(filter)) continue;
      count++;
      if (posX[i] < minPX) minPX = posX[i];
      if (posX[i] > maxPX) maxPX = posX[i];
      if (posZ[i] < minPZ) minPZ = posZ[i];
      if (posZ[i] > maxPZ) maxPZ = posZ[i];
    }
    if (!count) {
      msg.textContent = "Aucune allée ne correspond.";
      return;
    }
    msg.textContent = "";
    clearSelection();
    document.getElementById("details").style.display = "none";
    const cx = (minPX + maxPX) / 2, cz = (minPZ + maxPZ) / 2;
    const spanX = maxPX - minPX, spanZ = maxPZ - minPZ;
    // A single aisle is very narrow (spanX) but can be very long (spanZ up to
    // 700+m for I/J) — scaling camera height with spanZ like elsewhere put the
    // camera 100m+ in the air looking almost straight down at a sliver of
    // rack. Height is capped independently so the view stays low and along
    // the aisle instead, which is what actually shows the far end clearly.
    const height = Math.min(Math.max(spanZ * 0.12, 15), 80);
    const back = Math.max(spanZ * 0.55, 20);
    const side = Math.max(spanX, 10) + height * 0.6;
    controls.target.set(cx, 0, cz);
    camera.position.set(cx, height, cz - back - side * 0.3);
    controls.update();
  }
  document.getElementById("allee-goto-btn").addEventListener("click", goToAllee);
  document.getElementById("f-allee").addEventListener("keydown", (e) => {
    if (e.key === "Enter") goToAllee();
  });

  // ---------- 7. SEARCH / LOCATE ----------
  const empIndex = new Map();
  for (let i = 0; i < N; i++) empIndex.set(emplacements[i], i);

  const marker = new THREE.Mesh(
    new THREE.RingGeometry(0.9, 1.15, 24),
    new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, opacity: 0.95 })
  );
  marker.rotation.x = -Math.PI / 2;
  marker.visible = false;
  scene.add(marker);

  // per cellule, over its active locations (inactive ones can't be used) and
  // independent of the panel's filters: empty / full / partial counts for
  // storage (area ..-STOCK), and empty picking locations (area ..-PICK)
  const emptyStats = () => ({ E: 0, F: 0, P: 0, emptyPick: 0 });
  const cellStats = new Map();
  for (let i = 0; i < N; i++) {
    if (!actifArr[i] || !alleeY.has(alleeArr[i])) continue;
    const letter = alleeArr[i][0];
    if (!cellStats.has(letter)) cellStats.set(letter, emptyStats());
    const counts = cellStats.get(letter);
    if (areaArr[i].endsWith("-PICK")) {
      if (statutArr[i] === "E") counts.emptyPick++;
    } else if (areaArr[i].endsWith("-STOCK") && counts.hasOwnProperty(statutArr[i])) {
      counts[statutArr[i]]++;
    }
  }

  // per group of cellules, the dock lanes facing them: total and free,
  // reception (area ..-TRAVREC) and expedition (area ..-TRAVEXP) separately
  const DOCK_GROUP = { E: "E à H", F: "E à H", G: "E à H", H: "E à H", I: "I et J", J: "I et J", K: "K et M", M: "K et M" };
  const dockStats = new Map();
  for (let i = 0; i < N; i++) {
    const trv = traveeXZ.get(emplacements[i]);
    if (!trv || !actifArr[i]) continue;
    const kind = areaArr[i].endsWith("-TRAVREC") ? "rec" : areaArr[i].endsWith("-TRAVEXP") ? "exp" : null;
    if (!kind) continue;
    const group = DOCK_GROUP[trv.cell];
    if (!dockStats.has(group)) dockStats.set(group, { rec: { total: 0, free: 0 }, exp: { total: 0, free: 0 } });
    const counts = dockStats.get(group)[kind];
    counts.total++;
    if (statutTraveeArr[i] === "Libre") counts.free++;
  }

  const percent = (used, total) =>
    total ? ((used / total) * 100).toLocaleString("fr-FR", { maximumFractionDigits: 1 }) + " %" : "-";

  function dockCard(group) {
    const stats = dockStats.get(group);
    if (!stats) return "";
    // one column each, so the window stays as short as the storage one
    const column = (label, c) =>
      "<div><div class=\"det-row\"><b>" + label + "</b></div>" +
      '<div class="det-row">Taux d\'occupation</div>' +
      '<div class="det-rate">' + percent(c.total - c.free, c.total) + "</div>" +
      '<div class="det-row">Travées libres</div>' +
      '<div class="det-rate">' + (c.total ? c.free.toLocaleString("fr-FR") : "-") + "</div></div>";
    return (
      '<div class="det-card"><div class="det-row"><b>Cellules ' + group + " &middot; Travées</b></div>" +
      '<div class="det-cols">' + column("Réception", stats.rec) + column("Expédition", stats.exp) + "</div></div>"
    );
  }

  // second window next to the details; none for unplaced rows
  function cellCard(i) {
    const trv = traveeXZ.get(emplacements[i]);
    if (trv) return dockCard(DOCK_GROUP[trv.cell]);
    if (!alleeY.has(alleeArr[i])) return "";
    const letter = alleeArr[i][0];
    const c = cellStats.get(letter) || emptyStats();
    const used = c.F + c.P;
    const rate = percent(used, used + c.E);
    return (
      '<div class="det-card"><div class="det-row"><b>Cellule ' + letter + "</b></div>" +
      '<div class="det-row">Taux d\'occupation stockage</div>' +
      '<div class="det-rate">' + rate + "</div>" +
      '<div class="det-row">Picking vides</div>' +
      '<div class="det-rate">' + c.emptyPick.toLocaleString("fr-FR") + "</div></div>"
    );
  }

  function showDetails(i) {
    const panel = document.getElementById("details");
    panel.innerHTML =
      '<div class="det-card">' +
      '<div class="det-row"><b>' + emplacements[i] + "</b></div>" +
      '<div class="det-row">Allée: ' + (alleeArr[i] || "-") + " &middot; Position: " + positionArr[i] + " &middot; Niveau: " + niveauArr[i] + "</div>" +
      '<div class="det-row">Zone: ' + areaArr[i] + " &middot; Type: " + stypeArr[i] + "</div>" +
      (statutTraveeArr[i]
        ? '<div class="det-row">Travée: ' + statutTraveeArr[i] + "</div>"
        : '<div class="det-row">Statut: ' + statutLabel(statutArr[i]) + "</div>") +
      '<div class="det-row">Etat: ' + (actifArr[i] ? "Actif" : "Inactif") + "</div>" +
      '<div class="det-row">Dimensions (LxlxH cm): ' + lArr[i] + " x " + wArr[i] + " x " + hArr[i] + "</div>" +
      '<div class="det-row">Poids max: ' + poidsArr[i] + " kg</div></div>" +
      cellCard(i);
    panel.style.display = "flex";
  }

  function statutLabel(s) {
    return { E: "Vide (E)", F: "Plein (F)", P: "Partiel (P)", I: "Indispo (I)" }[s] || "Inconnu";
  }

  function locate(code) {
    const i = empIndex.get(code);
    if (i === undefined) {
      document.getElementById("search-msg").textContent = "Emplacement introuvable.";
      return;
    }
    document.getElementById("search-msg").textContent = "";
    marker.position.set(posX[i], niveauArr[i] * LEVEL_HEIGHT + 0.02, posZ[i]);
    marker.visible = true;
    selectEmplacement(i);
    const target = new THREE.Vector3(posX[i], posY[i], posZ[i]);
    controls.target.copy(target);
    const dir = new THREE.Vector3().subVectors(camera.position, controls.target).normalize();
    camera.position.copy(target.clone().add(dir.multiplyScalar(traveeXZ.has(code) ? 35 : 10)));
    camera.position.y = Math.max(camera.position.y, target.y + 4);
    showDetails(i);
  }

  document.getElementById("search-btn").addEventListener("click", () => {
    const val = document.getElementById("search-box").value.trim().toUpperCase();
    if (val) locate(val);
  });
  document.getElementById("search-box").addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.getElementById("search-btn").click();
  });

  // ---------- 8. RAYCAST CLICK ----------
  const raycaster = new THREE.Raycaster();
  const mouse = new THREE.Vector2();
  renderer.domElement.addEventListener("click", (ev) => {
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    const hits = raycaster.intersectObjects([activeMesh, inactiveMesh]);
    if (hits.length) {
      const hit = hits[0];
      const list = hit.object === activeMesh ? activeIdx : inactiveIdx;
      const i = list[hit.instanceId];
      marker.position.set(posX[i], niveauArr[i] * LEVEL_HEIGHT + 0.02, posZ[i]);
      marker.visible = true;
      selectEmplacement(i);
      showDetails(i);
    }
  });

  // ---------- 9. RESET VIEW ----------
  document.getElementById("reset-view").addEventListener("click", () => {
    homeView();
    marker.visible = false;
    clearSelection();
    document.getElementById("details").style.display = "none";
  });

  // ---------- 9b. MINIMAP NAVIGATION ----------
  document.querySelectorAll(".mm-cell").forEach((el) => {
    el.addEventListener("click", () => {
      const letter = el.dataset.letter;
      const origin = cellOrigin.get(letter);
      if (!origin) return;
      const cx = origin.x + origin.width / 2;
      const cz = origin.z + origin.depth / 2;
      const dist = Math.max(origin.width, origin.depth) * 1.1 + 15;
      // aim a little toward the near end so the aisle names on the floor stay in frame
      const aimZ = cz - origin.depth * 0.15;
      controls.target.set(cx, 0, aimZ);
      camera.position.set(cx, dist * 0.8, aimZ - dist * 0.55);
      marker.visible = false;
      clearSelection();
      document.getElementById("details").style.display = "none";
    });
  });

  document.getElementById("toggle-panel").addEventListener("click", () => {
    const p = document.getElementById("panel");
    p.classList.toggle("collapsed");
  });

  // ---------- 10. RESIZE + RENDER LOOP ----------
  function resize() {
    const w = canvasHost.clientWidth, h = canvasHost.clientHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  }
  window.addEventListener("resize", resize);
  resize();

  // Top-down-ish view of the whole site, oriented like the site plan, framed
  // to fit the part of the window the side panel doesn't cover.
  function homeView() {
    const w = canvasHost.clientWidth || 1;
    const panelShare = Math.min(330 / w, 0.4);
    const halfTan = Math.tan((camera.fov * Math.PI) / 360) * camera.aspect;
    const d = Math.max(((maxX - minX) / 2 / (halfTan * (1 - panelShare))) * 1.08, (maxY - minY) * 1.6);
    const tx = centerX + d * halfTan * panelShare; // screen right is -x
    controls.target.set(tx, 0, centerZ);
    camera.position.set(tx, d * 0.87, centerZ - d * 0.5);
    controls.update();
  }
  homeView();

  function animate() {
    requestAnimationFrame(animate);
    controls.update();
    if (marker.visible) marker.rotation.z += 0.02;
    renderer.render(scene, camera);
  }
  animate();

  applyFilters();

  const lastUpdateEl = document.getElementById("last-update");
  if (lastUpdateEl && META && META.generated_at) {
    lastUpdateEl.textContent = "Données du " + META.generated_at;
  }

  document.getElementById("loading").style.display = "none";
})();
