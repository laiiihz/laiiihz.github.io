export interface FluidCursorController {
  step(dtSeconds: number): void;
  resize(): void;
  setReducedMotion(reduced: boolean): void;
  destroy(): void;
}

interface ElementMagnetState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  targetX: number;
  targetY: number;
}

interface CandidateTarget {
  el: HTMLElement;
  cx: number;
  cy: number;
  hx: number;
  hy: number;
  radius: number;
  sdf: number;
  distCenter: number;
  wrappable: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  '[role="button"]:not([aria-disabled="true"])',
  'summary',
  'label[for]',
  'input:not([type="hidden"]):not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[data-cursor-magnetic]',
].join(',');

// Base geometry (default circle diameter = 22px)
const BASE_RADIUS = 11;
const CONTOUR_SAMPLES = 48;
const MIDPOINT_COMP = 1 / Math.cos(Math.PI / CONTOUR_SAMPLES);

// Water-droplet acceleration physics
const VELOCITY_SMOOTH_TAU = 0.032; // s — band-limited velocity/acceleration filter
const ACCEL_NORM = 10500; // px/s^2 producing ~1.0 deformation drive
const VEL_NORM = 4200; // px/s gentle viscous drag so steady fast sweeps stay fluid
const MAX_ACCEL = 32000;
const MAX_VEL = 5600;
const DROP_OMEGA = 23.0; // rad/s surface-tension natural frequency
const DROP_ZETA = 0.56; // slightly underdamped for organic liquid settle

// Magnetic proximity & snapping
const ATTRACT_RADIUS = 50; // px outside element border where magnetic field starts
const HYSTERESIS_PX = 4; // avoids flicker near adjacent buttons (e.g. theme toggle)
const MAX_WRAP_WIDTH = 240;
const MAX_WRAP_HEIGHT = 120;
const LARGE_TARGET_RADIUS = 15.5;
const SNAP_STIFFNESS = 320;
const SNAP_DAMPING = 25.5;
const POS_SNAP_STIFFNESS = 340;
const POS_SNAP_DAMPING = 28;
const EL_MAGNET_STIFFNESS = 260;
const EL_MAGNET_DAMPING = 24;

// Precomputed unit-circle angles for GC-free contour generation
const COS_TABLE = new Float64Array(CONTOUR_SAMPLES);
const SIN_TABLE = new Float64Array(CONTOUR_SAMPLES);
for (let i = 0; i < CONTOUR_SAMPLES; i++) {
  const angle = (i / CONTOUR_SAMPLES) * Math.PI * 2;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep01(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function softCapVector(x: number, y: number, limit: number): [number, number] {
  const mag = Math.hypot(x, y);
  if (mag <= 1e-6) return [0, 0];
  const capped = limit * Math.tanh(mag / limit);
  const scale = capped / mag;
  return [x * scale, y * scale];
}

function roundedBoxSdf(
  px: number,
  py: number,
  cx: number,
  cy: number,
  hx: number,
  hy: number,
  r: number,
): number {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

export function createFluidCursorController(): FluidCursorController | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }

  const root = document.documentElement;
  const finePointerMq = window.matchMedia('(hover: hover) and (pointer: fine)');

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'fluid-cursor');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '320');
  svg.setAttribute('height', '320');
  svg.setAttribute('viewBox', '-160 -160 320 320');

  const pathEl = document.createElementNS(SVG_NS, 'path');
  pathEl.setAttribute('class', 'fluid-cursor-shape');
  svg.appendChild(pathEl);
  document.body.appendChild(svg);

  // Contour scratch buffers (zero per-frame allocations)
  const ptsX = new Float64Array(CONTOUR_SAMPLES);
  const ptsY = new Float64Array(CONTOUR_SAMPLES);

  // Interactive target cache & magnetic element states
  let interactiveEls: HTMLElement[] = [];
  let targetsDirty = true;
  const magnetStates = new WeakMap<HTMLElement, ElementMagnetState>();
  const activeMagnetEls = new Set<HTMLElement>();

  // Pointer state
  let enabled = finePointerMq.matches;
  let visible = false;
  let hasPointer = false;
  let isPressed = false;
  let reducedMotion = false;
  let destroyed = false;

  let pointerX = 0;
  let pointerY = 0;
  let prevSampleX = 0;
  let prevSampleY = 0;

  // Filtered velocity for acceleration computation
  let smoothVx = 0;
  let smoothVy = 0;

  // Fluid droplet deformation spring state (q points toward trailing tail)
  let qx = 0;
  let qy = 0;
  let qvx = 0;
  let qvy = 0;
  let lastHeadAngle = 0;

  // Rendered cursor center & velocity (for smooth magnetic lock/release)
  let currX = 0;
  let currY = 0;
  let currVx = 0;
  let currVy = 0;

  // Snap morph state
  let snap = 0;
  let snapVel = 0;
  let lockedEl: HTMLElement | null = null;
  let attractedEl: HTMLElement | null = null;
  let wrapHx = BASE_RADIUS;
  let wrapHy = BASE_RADIUS;
  let wrapR = BASE_RADIUS;

  // Tactile press compression & smooth free radius
  let pressScale = 1;
  let currFreeRadius = BASE_RADIUS;

  // Idle tracking to skip redundant layout reads & DOM writes
  let idle = false;
  let needsRender = true;
  let lastTransform = '';

  function syncActiveAttribute(): void {
    if (enabled && !destroyed) {
      root.dataset.customCursor = 'active';
    } else {
      delete root.dataset.customCursor;
    }
  }

  function setVisible(next: boolean): void {
    if (visible === next) return;
    visible = next;
    svg.dataset.visible = next ? 'true' : 'false';
  }

  function refreshInteractiveElements(): void {
    targetsDirty = false;
    interactiveEls = Array.from(
      document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR),
    ).filter((el) => !el.hasAttribute('data-cursor-ignore'));
  }

  const mutationObserver = new MutationObserver(() => {
    targetsDirty = true;
    idle = false;
    needsRender = true;
  });
  mutationObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class', 'data-cursor-ignore'],
  });

  function findNearestTarget(px: number, py: number): CandidateTarget | null {
    if (targetsDirty) refreshInteractiveElements();

    let best: CandidateTarget | null = null;
    let bestScore = Infinity;

    for (let i = 0; i < interactiveEls.length; i++) {
      const el = interactiveEls[i];
      if (!el.isConnected) continue;

      const rawRect = el.getBoundingClientRect();
      if (rawRect.width < 4 || rawRect.height < 4) continue;

      // Subtract our own magnetic offset to measure true layout coordinates
      const mag = magnetStates.get(el);
      const ox = mag ? mag.x : 0;
      const oy = mag ? mag.y : 0;
      const left = rawRect.left - ox;
      const top = rawRect.top - oy;
      const right = rawRect.right - ox;
      const bottom = rawRect.bottom - oy;

      // Cheap AABB broad-phase cull before reading computed styles
      const dxBox = Math.max(left - px, 0, px - right);
      const dyBox = Math.max(top - py, 0, py - bottom);
      const boxDist = Math.hypot(dxBox, dyBox);
      if (boxDist > ATTRACT_RADIUS + 8) continue;

      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.pointerEvents === 'none'
      ) {
        continue;
      }

      const w = right - left;
      const h = bottom - top;
      const hx = w * 0.5;
      const hy = h * 0.5;
      const cx = left + hx;
      const cy = top + hy;
      const minHalf = Math.min(hx, hy);

      const parsedRadius = Number.parseFloat(style.borderTopLeftRadius) || 0;
      const radius = clamp(parsedRadius, 0, minHalf);

      const sdf = roundedBoxSdf(px, py, cx, cy, hx, hy, radius);
      if (sdf > ATTRACT_RADIUS) continue;

      const distCenter = Math.hypot(px - cx, py - cy);

      // Score prefers elements the pointer is inside (sdf <= 0), then nearest edge,
      // breaking ties by center proximity with small hysteresis for stability.
      const edgeMetric = Math.max(sdf, 0);
      const isPreferred = el === lockedEl || el === attractedEl;
      const hysteresis = isPreferred ? HYSTERESIS_PX : 0;
      const score = edgeMetric * 10 + distCenter * 0.08 - hysteresis;

      if (score < bestScore) {
        bestScore = score;
        best = {
          el,
          cx,
          cy,
          hx,
          hy,
          radius,
          sdf,
          distCenter,
          wrappable: w <= MAX_WRAP_WIDTH && h <= MAX_WRAP_HEIGHT,
        };
      }
    }

    return best;
  }

  function releaseAllElementMagnets(): void {
    for (const el of activeMagnetEls) {
      const st = magnetStates.get(el);
      if (st) {
        st.targetX = 0;
        st.targetY = 0;
      }
    }
  }

  function stepElementMagnets(dt: number): boolean {
    let anyMoving = false;
    const subSteps = dt > 0.025 ? 2 : 1;
    const h = dt / subSteps;

    for (const el of Array.from(activeMagnetEls)) {
      const st = magnetStates.get(el);
      if (!st || !el.isConnected) {
        activeMagnetEls.delete(el);
        continue;
      }

      for (let s = 0; s < subSteps; s++) {
        const ax =
          -EL_MAGNET_STIFFNESS * (st.x - st.targetX) - EL_MAGNET_DAMPING * st.vx;
        const ay =
          -EL_MAGNET_STIFFNESS * (st.y - st.targetY) - EL_MAGNET_DAMPING * st.vy;
        st.vx += ax * h;
        st.vy += ay * h;
        st.x += st.vx * h;
        st.y += st.vy * h;
      }

      const settled =
        Math.abs(st.x) < 0.03 &&
        Math.abs(st.y) < 0.03 &&
        Math.abs(st.vx) < 0.2 &&
        Math.abs(st.vy) < 0.2 &&
        st.targetX === 0 &&
        st.targetY === 0;

      if (settled) {
        st.x = 0;
        st.y = 0;
        st.vx = 0;
        st.vy = 0;
        el.style.translate = '';
        activeMagnetEls.delete(el);
      } else {
        el.style.translate = `${st.x.toFixed(2)}px ${st.y.toFixed(2)}px`;
        anyMoving = true;
      }
    }

    return anyMoving;
  }

  function renderContour(
    radius: number,
    deform: number,
    headAngle: number,
    snapAmount: number,
    targetHx: number,
    targetHy: number,
    targetCornerR: number,
  ): void {
    const snapBlend = clamp(snapAmount, 0, 1);
    // Allow subtle elastic liquid pop if snap spring briefly overshoots 1.0
    const overshootScale = 1 + Math.max(0, snapAmount - 1) * 0.45;
    const hx = targetHx * overshootScale;
    const hy = targetHy * overshootScale;
    const cr = Math.min(targetCornerR * overshootScale, hx, hy);
    const ix = Math.max(0, hx - cr);
    const iy = Math.max(0, hy - cr);

    // Water-droplet parametric geometry (piriform / teardrop family):
    // x(a) = xShift + halfLen * cos(a), y(a) = b * sin(a) * (1 + k * cos(a))
    // High k (up to 0.72) yields a plump rounded leading head tapering cleanly
    // into a sleek liquid tail, while m = 0 reduces to an exact circle.
    const m = clamp(deform, 0, 1);
    const af = radius * (1 + 0.14 * m);
    const at = radius * (1 + 1.52 * m);
    const halfLen = 0.5 * (af + at);
    const xShift = 0.5 * (af - at);
    const b = radius / Math.pow(1 + 0.83 * m, 0.78);
    const taperK = 0.72 * m;

    const cosT = Math.cos(headAngle);
    const sinT = Math.sin(headAngle);
    const hasSnap = snapBlend > 0.0005;

    for (let i = 0; i < CONTOUR_SAMPLES; i++) {
      const cw = COS_TABLE[i];
      const sw = SIN_TABLE[i];

      // Droplet contour evaluated in world-angle correspondence (zero twist during morph)
      const ca = cw * cosT + sw * sinT;
      const sa = sw * cosT - cw * sinT;
      const lx = xShift + halfLen * ca;
      const ly = b * sa * (1 + taperK * ca);
      const dropX = (lx * cosT - ly * sinT) * MIDPOINT_COMP;
      const dropY = (lx * sinT + ly * cosT) * MIDPOINT_COMP;

      if (!hasSnap) {
        ptsX[i] = dropX;
        ptsY[i] = dropY;
        continue;
      }

      // Rounded-rectangle contour with aspect-balanced eccentric-anomaly ray distribution
      const ex = hx * cw;
      const ey = hy * sw;
      const elen = Math.hypot(ex, ey) || 1;
      const ux = Math.abs(ex) / elen;
      const uy = Math.abs(ey) / elen;

      let rxAbs: number;
      let ryAbs: number;
      if (ux > 1e-6 && (hx / ux) * uy <= iy + 1e-6) {
        rxAbs = hx;
        ryAbs = (hx / ux) * uy;
      } else if (uy > 1e-6 && (hy / uy) * ux <= ix + 1e-6) {
        rxAbs = (hy / uy) * ux;
        ryAbs = hy;
      } else {
        const proj = ux * ix + uy * iy;
        const disc = Math.max(0, proj * proj - (ix * ix + iy * iy - cr * cr));
        const t = proj + Math.sqrt(disc);
        rxAbs = t * ux;
        ryAbs = t * uy;
      }

      const rectX = (cw < 0 ? -rxAbs : rxAbs) * MIDPOINT_COMP;
      const rectY = (sw < 0 ? -ryAbs : ryAbs) * MIDPOINT_COMP;

      ptsX[i] = dropX + (rectX - dropX) * snapBlend;
      ptsY[i] = dropY + (rectY - dropY) * snapBlend;
    }

    // Closed quadratic B-spline through edge midpoints: C1 smooth, zero corner overshoot
    const startX = (ptsX[CONTOUR_SAMPLES - 1] + ptsX[0]) * 0.5;
    const startY = (ptsY[CONTOUR_SAMPLES - 1] + ptsY[0]) * 0.5;
    let d = `M${startX.toFixed(2)} ${startY.toFixed(2)}`;
    for (let i = 0; i < CONTOUR_SAMPLES; i++) {
      const next = i + 1 < CONTOUR_SAMPLES ? i + 1 : 0;
      const mx = (ptsX[i] + ptsX[next]) * 0.5;
      const my = (ptsY[i] + ptsY[next]) * 0.5;
      d += `Q${ptsX[i].toFixed(2)} ${ptsY[i].toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`;
    }
    d += 'Z';
    pathEl.setAttribute('d', d);
  }

  function resetKinematicsAt(x: number, y: number): void {
    pointerX = x;
    pointerY = y;
    prevSampleX = x;
    prevSampleY = y;
    currX = x;
    currY = y;
    currVx = 0;
    currVy = 0;
    smoothVx = 0;
    smoothVy = 0;
    qx = 0;
    qy = 0;
    qvx = 0;
    qvy = 0;
  }

  function onPointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      if (enabled) {
        enabled = false;
        syncActiveAttribute();
      }
      setVisible(false);
      releaseAllElementMagnets();
      return;
    }

    if (!enabled) {
      enabled = true;
      syncActiveAttribute();
    }

    if (!hasPointer || !visible) {
      hasPointer = true;
      resetKinematicsAt(e.clientX, e.clientY);
      setVisible(true);
    } else {
      pointerX = e.clientX;
      pointerY = e.clientY;
    }
    idle = false;
    needsRender = true;
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      if (enabled) {
        enabled = false;
        syncActiveAttribute();
      }
      setVisible(false);
      return;
    }
    isPressed = true;
    pointerX = e.clientX;
    pointerY = e.clientY;
    if (!hasPointer) {
      hasPointer = true;
      resetKinematicsAt(e.clientX, e.clientY);
      setVisible(true);
    }
    idle = false;
    needsRender = true;
  }

  function onPointerUp(): void {
    if (!isPressed) return;
    isPressed = false;
    idle = false;
    needsRender = true;
  }

  function onScroll(): void {
    idle = false;
    needsRender = true;
  }

  function hideCursor(): void {
    isPressed = false;
    lockedEl = null;
    attractedEl = null;
    setVisible(false);
    releaseAllElementMagnets();
    idle = false;
    needsRender = true;
  }

  function onMouseOut(e: MouseEvent): void {
    if (!e.relatedTarget) {
      hideCursor();
    }
  }

  function onFinePointerChange(e: MediaQueryListEvent): void {
    enabled = e.matches;
    syncActiveAttribute();
    if (!enabled) {
      hideCursor();
    }
  }

  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerdown', onPointerDown, { passive: true });
  window.addEventListener('pointerup', onPointerUp, { passive: true });
  window.addEventListener('pointercancel', onPointerUp, { passive: true });
  window.addEventListener('mouseout', onMouseOut, { passive: true });
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  window.addEventListener('blur', hideCursor);
  document.addEventListener('pointerleave', hideCursor);
  finePointerMq.addEventListener('change', onFinePointerChange);

  syncActiveAttribute();
  renderContour(BASE_RADIUS, 0, 0, 0, BASE_RADIUS, BASE_RADIUS, BASE_RADIUS);

  return {
    step(dtSeconds: number): void {
      if (destroyed) return;
      const dt = clamp(dtSeconds, 0.001, 0.05);

      const magnetsAnimating = stepElementMagnets(dt);
      if (!enabled || !visible || !hasPointer) {
        return;
      }
      if (idle && !magnetsAnimating) {
        return;
      }

      // 1. Sample pointer velocity & band-limited acceleration
      const rawVx = (pointerX - prevSampleX) / dt;
      const rawVy = (pointerY - prevSampleY) / dt;
      prevSampleX = pointerX;
      prevSampleY = pointerY;

      const velAlpha = 1 - Math.exp(-dt / VELOCITY_SMOOTH_TAU);
      const prevSmoothVx = smoothVx;
      const prevSmoothVy = smoothVy;
      smoothVx += (rawVx - smoothVx) * velAlpha;
      smoothVy += (rawVy - smoothVy) * velAlpha;

      const rawAx = (smoothVx - prevSmoothVx) / dt;
      const rawAy = (smoothVy - prevSmoothVy) / dt;

      const [capAx, capAy] = softCapVector(rawAx, rawAy, MAX_ACCEL);
      const [capVx, capVy] = softCapVector(smoothVx, smoothVy, MAX_VEL);

      // 2. Magnetic proximity detection
      const nearest = findNearestTarget(pointerX, pointerY);
      const isSnappedNow = nearest !== null && nearest.sdf <= 0;
      const isWrappableSnap = isSnappedNow && nearest.wrappable;

      let approach = 0;
      let attractPullX = 0;
      let attractPullY = 0;
      let attractDriveX = 0;
      let attractDriveY = 0;

      // Default release of previously attracted/locked elements
      releaseAllElementMagnets();

      if (nearest) {
        attractedEl = nearest.el;
        approach =
          nearest.sdf <= 0
            ? 1
            : smoothstep01(1 - clamp(nearest.sdf, 0, ATTRACT_RADIUS) / ATTRACT_RADIUS);

        // Closest point slightly inside element rim so approach pulls toward nearest edge
        const inset = Math.min(5, nearest.hx * 0.5, nearest.hy * 0.5);
        const nearX = clamp(
          pointerX,
          nearest.cx - (nearest.hx - inset),
          nearest.cx + (nearest.hx - inset),
        );
        const nearY = clamp(
          pointerY,
          nearest.cy - (nearest.hy - inset),
          nearest.cy + (nearest.hy - inset),
        );

        const toRimX = nearX - pointerX;
        const toRimY = nearY - pointerY;
        const toRimDist = Math.hypot(toRimX, toRimY);

        if (!isSnappedNow && approach > 0.001) {
          // Magnetic gravity bends cursor toward nearby interactive element
          const pullStrength = Math.pow(approach, 1.8) * 0.52;
          const pullCap = Math.min(toRimDist * pullStrength, 16);
          if (toRimDist > 1e-4) {
            const nx = toRimX / toRimDist;
            const ny = toRimY / toRimDist;
            attractPullX = nx * pullCap;
            attractPullY = ny * pullCap;
            // Capillary liquid reach: droplet stretches toward the nearby button
            // (q points toward tail, so negate direction toward target)
            const reachMag = approach * approach * 0.78;
            attractDriveX = -nx * reachMag;
            attractDriveY = -ny * reachMag;
          }
        }

        // Subtle magnetic nudge on the interactive element itself (skipped on reduced motion)
        if (!reducedMotion && nearest.wrappable) {
          let st = magnetStates.get(nearest.el);
          if (!st) {
            st = { x: 0, y: 0, vx: 0, vy: 0, targetX: 0, targetY: 0 };
            magnetStates.set(nearest.el, st);
          }
          const inGroupedToggle = nearest.el.closest('.theme-toggle') !== null;
          const maxNudge = inGroupedToggle ? 2.0 : 3.4;

          if (isSnappedNow) {
            const offX = (pointerX - nearest.cx) * 0.11;
            const offY = (pointerY - nearest.cy) * 0.11;
            const [nx, ny] = softCapVector(offX, offY, maxNudge);
            st.targetX = nx;
            st.targetY = ny;
          } else if (toRimDist > 1e-4) {
            const nudge = approach * approach * (maxNudge * 0.5);
            st.targetX = (-toRimX / toRimDist) * nudge;
            st.targetY = (-toRimY / toRimDist) * nudge;
          }
          activeMagnetEls.add(nearest.el);
        }
      } else {
        attractedEl = null;
      }

      // 3. Target wrap contour & cursor center
      let targetCenterX = pointerX + attractPullX;
      let targetCenterY = pointerY + attractPullY;
      let snapTarget = 0;
      let freeRadius = BASE_RADIUS;

      if (isWrappableSnap && nearest) {
        snapTarget = 1;
        const pad = clamp(Math.min(nearest.hx, nearest.hy) * 0.2, 3.2, 5.2);
        const goalHx = nearest.hx + pad;
        const goalHy = nearest.hy + pad;
        const baseR =
          nearest.radius < 4
            ? Math.min(8, Math.min(nearest.hx, nearest.hy) * 0.5)
            : nearest.radius;
        const goalR = Math.min(baseR + pad * 0.72, Math.min(goalHx, goalHy));

        // Fresh snap from free space initializes wrap geometry directly so it
        // never flashes an old button's dimensions.
        if (lockedEl === null && snap < 0.05) {
          wrapHx = goalHx;
          wrapHy = goalHy;
          wrapR = goalR;
        } else {
          const geomFollow = 1 - Math.exp(-dt * 24);
          wrapHx += (goalHx - wrapHx) * geomFollow;
          wrapHy += (goalHy - wrapHy) * geomFollow;
          wrapR += (goalR - wrapR) * geomFollow;
        }
        lockedEl = nearest.el;

        const parallaxX = clamp((pointerX - nearest.cx) * 0.16, -6, 6);
        const parallaxY = clamp((pointerY - nearest.cy) * 0.16, -6, 6);
        targetCenterX = nearest.cx + parallaxX;
        targetCenterY = nearest.cy + parallaxY;
      } else {
        lockedEl = null;
        if (isSnappedNow && nearest && !nearest.wrappable) {
          // Oversized interactive container: gently enlarge bubble instead of inverting a giant box
          freeRadius = LARGE_TARGET_RADIUS;
        } else if (approach > 0) {
          // Gentle pre-swell right as the droplet touches an interactive edge
          freeRadius = BASE_RADIUS + approach * approach * 1.4;
        }
      }

      // 4. Integrate springs (sub-stepped for frame-rate independence)
      const subSteps = dt > 0.025 ? 2 : 1;
      const h = dt / subSteps;

      // Water droplet acceleration + velocity inertia + capillary approach pull
      const motionGain = reducedMotion ? 0.18 : 1.0;
      const driveX =
        (-(capAx / ACCEL_NORM) - capVx / VEL_NORM) * motionGain +
        attractDriveX * (reducedMotion ? 0.35 : 1.0);
      const driveY =
        (-(capAy / ACCEL_NORM) - capVy / VEL_NORM) * motionGain +
        attractDriveY * (reducedMotion ? 0.35 : 1.0);

      const omega = reducedMotion ? 30 : DROP_OMEGA;
      const zeta = reducedMotion ? 1.0 : DROP_ZETA;
      const omegaSq = omega * omega;
      const damp = 2 * zeta * omega;

      const snapStiff = reducedMotion ? 420 : SNAP_STIFFNESS;
      const snapDamp = reducedMotion ? 41 : SNAP_DAMPING;

      for (let s = 0; s < subSteps; s++) {
        // Droplet deformation spring
        const ddQx = omegaSq * (driveX - qx) - damp * qvx;
        const ddQy = omegaSq * (driveY - qy) - damp * qvy;
        qvx += ddQx * h;
        qvy += ddQy * h;
        qx += qvx * h;
        qy += qvy * h;

        // Snap morph spring
        const ddSnap = snapStiff * (snapTarget - snap) - snapDamp * snapVel;
        snapVel += ddSnap * h;
        snap = Math.max(0, snap + snapVel * h);

        // Cursor center position: crisp direct follow when free, spring lock when snapped
        if (snapTarget > 0.5 || snap > 0.08) {
          const ax = POS_SNAP_STIFFNESS * (targetCenterX - currX) - POS_SNAP_DAMPING * currVx;
          const ay = POS_SNAP_STIFFNESS * (targetCenterY - currY) - POS_SNAP_DAMPING * currVy;
          currVx += ax * h;
          currVy += ay * h;
          currX += currVx * h;
          currY += currVy * h;
        } else {
          const follow = 1 - Math.exp(-h * 46);
          const nextX = currX + (targetCenterX - currX) * follow;
          const nextY = currY + (targetCenterY - currY) * follow;
          currVx = (nextX - currX) / h;
          currVy = (nextY - currY) / h;
          currX = nextX;
          currY = nextY;
        }
      }

      // Press scale & free-radius smoothing (matches button :active squish when snapped)
      const pressTarget = isPressed ? (snap > 0.5 ? 0.92 : 0.84) : 1.0;
      const smoothRate = 1 - Math.exp(-dt * 26);
      pressScale += (pressTarget - pressScale) * smoothRate;
      currFreeRadius += (freeRadius - currFreeRadius) * smoothRate;

      // 5. Compute water droplet deformation magnitude & orientation
      const qMag = Math.hypot(qx, qy);
      if (qMag > 1e-4) {
        lastHeadAngle = Math.atan2(-qy, -qx);
      }

      // Attenuate droplet stretch while snapped so wrapped button shape stays crisp
      const deform = Math.tanh(qMag) * (1 - clamp(snap, 0, 1) * 0.82);

      // 6. Idle check to skip unnecessary DOM updates
      const posErr = Math.hypot(targetCenterX - currX, targetCenterY - currY);
      const isSettled =
        !needsRender &&
        !magnetsAnimating &&
        posErr < 0.05 &&
        Math.hypot(currVx, currVy) < 0.5 &&
        Math.hypot(driveX - qx, driveY - qy) < 0.001 &&
        Math.hypot(qvx, qvy) < 0.005 &&
        Math.abs(snapTarget - snap) < 0.001 &&
        Math.abs(snapVel) < 0.005 &&
        Math.abs(pressTarget - pressScale) < 0.001 &&
        Math.abs(freeRadius - currFreeRadius) < 0.02 &&
        Math.hypot(smoothVx, smoothVy) < 1;

      if (isSettled) {
        idle = true;
        return;
      }
      needsRender = false;

      const nextTransform = `translate3d(${currX.toFixed(2)}px, ${currY.toFixed(2)}px, 0)`;
      if (nextTransform !== lastTransform) {
        lastTransform = nextTransform;
        svg.style.transform = nextTransform;
      }

      renderContour(
        currFreeRadius * pressScale,
        deform,
        lastHeadAngle,
        snap,
        wrapHx * pressScale,
        wrapHy * pressScale,
        wrapR * pressScale,
      );
    },

    resize(): void {
      targetsDirty = true;
      idle = false;
      needsRender = true;
    },

    setReducedMotion(reduced: boolean): void {
      reducedMotion = reduced;
      if (reduced) {
        releaseAllElementMagnets();
      }
      idle = false;
      needsRender = true;
    },

    destroy(): void {
      destroyed = true;
      mutationObserver.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('mouseout', onMouseOut);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', hideCursor);
      document.removeEventListener('pointerleave', hideCursor);
      finePointerMq.removeEventListener('change', onFinePointerChange);

      for (const el of activeMagnetEls) {
        el.style.translate = '';
      }
      activeMagnetEls.clear();
      delete root.dataset.customCursor;
      svg.remove();
    },
  };
}
