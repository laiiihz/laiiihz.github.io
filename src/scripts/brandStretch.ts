export interface BrandStretchController {
  step(dtSeconds: number): void;
  resize(): void;
  setReducedMotion(reduced: boolean): void;
  destroy(): void;
}

const MAX_TOTAL_STRETCH_RATIO = 0.24;
const MAX_CHAR_SCALE_X = 1.62;
const BASE_WEIGHT = 0.34;
const PEAK_WEIGHT = 1.16;
const SAFETY_INSET_PX = 2;

const SPRING_STIFFNESS = 230;
const SPRING_DAMPING = 24.5;
const REDUCED_STIFFNESS = 320;
const REDUCED_DAMPING = 38;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function createBrandStretchController(
  wrap: HTMLElement,
  heading: HTMLElement,
): BrandStretchController | null {
  const chars = Array.from(heading.querySelectorAll<HTMLElement>('.brand-char'));
  const count = chars.length;
  if (count === 0) return null;

  heading.dataset.stretchReady = 'true';

  const restLeft = new Float64Array(count);
  const restWidth = new Float64Array(count);
  const restCenter = new Float64Array(count);
  const gaps = new Float64Array(count);
  const weights = new Float64Array(count);

  const scales = new Float64Array(count);
  const velocities = new Float64Array(count);
  const targetScales = new Float64Array(count);
  scales.fill(1);
  targetScales.fill(1);

  let restTotalWidth = 0;
  let availableWidth = 0;
  let currentVisualWidth = 0;

  let isHovered = false;
  let active = false;
  let willChangeApplied = false;
  let reducedMotion = false;
  let destroyed = false;

  let pointerRatioTarget = 0.5;
  let pointerRatioCurr = 0.5;

  function setWillChange(enabled: boolean): void {
    if (willChangeApplied === enabled) return;
    willChangeApplied = enabled;
    const val = enabled ? 'transform' : '';
    for (let i = 0; i < count; i++) {
      chars[i].style.willChange = val;
    }
  }

  function applyTransforms(): void {
    let cursorX = 0;
    for (let i = 0; i < count; i++) {
      const sx = scales[i];
      const tx = cursorX - restLeft[i];
      chars[i].style.transform = `translate3d(${tx.toFixed(3)}px, 0, 0) scaleX(${sx.toFixed(5)})`;
      cursorX += restWidth[i] * sx + gaps[i];
    }
    currentVisualWidth = cursorX;
  }

  function clearTransforms(): void {
    for (let i = 0; i < count; i++) {
      chars[i].style.transform = '';
    }
    currentVisualWidth = restTotalWidth;
  }

  function measure(): void {
    if (destroyed) return;

    const hadTransforms = active;
    if (hadTransforms) {
      for (let i = 0; i < count; i++) {
        chars[i].style.transform = 'none';
      }
    }

    const wrapRect = wrap.getBoundingClientRect();
    const rects = chars.map((el) => el.getBoundingClientRect());
    const originX = rects[0].left;

    for (let i = 0; i < count; i++) {
      restLeft[i] = rects[i].left - originX;
      restWidth[i] = rects[i].width;
      restCenter[i] = restLeft[i] + restWidth[i] * 0.5;
      gaps[i] = i < count - 1 ? rects[i + 1].left - rects[i].right : 0;
    }

    restTotalWidth = rects[count - 1].right - originX;
    availableWidth = wrapRect.width;

    if (hadTransforms) {
      applyTransforms();
    } else {
      currentVisualWidth = restTotalWidth;
    }
  }

  function computeTargets(): void {
    if (!isHovered || restTotalWidth <= 1) {
      targetScales.fill(1);
      return;
    }

    const availableExtra = Math.max(0, availableWidth - restTotalWidth - SAFETY_INSET_PX);
    const totalExtra = Math.min(availableExtra, restTotalWidth * MAX_TOTAL_STRETCH_RATIO);

    if (totalExtra <= 0.5) {
      targetScales.fill(1);
      return;
    }

    if (reducedMotion) {
      const uniformScale = Math.min(
        MAX_CHAR_SCALE_X,
        1 + (totalExtra * 0.72) / restTotalWidth,
      );
      targetScales.fill(uniformScale);
      return;
    }

    const localX = pointerRatioCurr * restTotalWidth;
    const sigma = Math.max(restTotalWidth * 0.25, 48);
    let weightedSum = 0;

    for (let i = 0; i < count; i++) {
      const d = (restCenter[i] - localX) / sigma;
      const w = BASE_WEIGHT + PEAK_WEIGHT * Math.exp(-d * d);
      weights[i] = w;
      weightedSum += w * restWidth[i];
    }

    const lambda = weightedSum > 0 ? totalExtra / weightedSum : 0;
    for (let i = 0; i < count; i++) {
      targetScales[i] = Math.min(MAX_CHAR_SCALE_X, 1 + lambda * weights[i]);
    }
  }

  function onPointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') return;
    if (restTotalWidth <= 1) measure();

    const headingRect = heading.getBoundingClientRect();
    const hitWidth = isHovered
      ? Math.max(restTotalWidth, currentVisualWidth)
      : restTotalWidth;
    const padX = isHovered ? 8 : 4;
    const padY = isHovered ? 10 : 4;

    const inX =
      e.clientX >= headingRect.left - padX &&
      e.clientX <= headingRect.left + hitWidth + padX;
    const inY =
      e.clientY >= headingRect.top - padY &&
      e.clientY <= headingRect.bottom + padY;

    if (inX && inY) {
      const ratio = clamp((e.clientX - headingRect.left) / Math.max(hitWidth, 1), 0, 1);
      if (!isHovered) {
        isHovered = true;
        pointerRatioCurr = ratio;
        setWillChange(true);
      }
      pointerRatioTarget = ratio;
      active = true;
    } else if (isHovered) {
      isHovered = false;
    }
  }

  function onPointerLeave(): void {
    isHovered = false;
  }

  wrap.addEventListener('pointermove', onPointerMove, { passive: true });
  wrap.addEventListener('pointerleave', onPointerLeave, { passive: true });
  wrap.addEventListener('pointercancel', onPointerLeave, { passive: true });

  measure();
  document.fonts?.ready.then(() => {
    if (!destroyed) measure();
  });

  return {
    step(dtSeconds: number): void {
      if (!active) return;

      const dt = clamp(dtSeconds, 0.001, 0.05);
      const ptrFollow = 1 - Math.exp(-dt * 18);
      pointerRatioCurr += (pointerRatioTarget - pointerRatioCurr) * ptrFollow;

      computeTargets();

      const stiffness = reducedMotion ? REDUCED_STIFFNESS : SPRING_STIFFNESS;
      const damping = reducedMotion ? REDUCED_DAMPING : SPRING_DAMPING;

      // Sub-step when frame time is long to keep spring integration rock-solid.
      const subSteps = dt > 0.025 ? 2 : 1;
      const h = dt / subSteps;

      for (let s = 0; s < subSteps; s++) {
        for (let i = 0; i < count; i++) {
          const disp = scales[i] - targetScales[i];
          const accel = -stiffness * disp - damping * velocities[i];
          velocities[i] += accel * h;
          scales[i] = Math.max(0.85, scales[i] + velocities[i] * h);
        }
      }

      if (!isHovered) {
        let settled = true;
        for (let i = 0; i < count; i++) {
          if (Math.abs(scales[i] - 1) > 0.0003 || Math.abs(velocities[i]) > 0.001) {
            settled = false;
            break;
          }
        }
        if (settled) {
          scales.fill(1);
          velocities.fill(0);
          targetScales.fill(1);
          clearTransforms();
          setWillChange(false);
          active = false;
          return;
        }
      }

      applyTransforms();
    },

    resize(): void {
      measure();
    },

    setReducedMotion(reduced: boolean): void {
      reducedMotion = reduced;
    },

    destroy(): void {
      destroyed = true;
      wrap.removeEventListener('pointermove', onPointerMove);
      wrap.removeEventListener('pointerleave', onPointerLeave);
      wrap.removeEventListener('pointercancel', onPointerLeave);
      clearTransforms();
      setWillChange(false);
      delete heading.dataset.stretchReady;
    },
  };
}
